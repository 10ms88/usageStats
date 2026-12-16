//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/parentscontrol/agent/internal/config"
	"github.com/parentscontrol/agent/internal/runner"
	"github.com/parentscontrol/agent/internal/sender"
	"github.com/parentscontrol/agent/internal/update"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// ---------- здоровье: загрузка Windows и время во сне ----------

var (
	kernel32                       = windows.NewLazySystemDLL("kernel32.dll")
	procGetTickCount64             = kernel32.NewProc("GetTickCount64")
	procQueryUnbiasedInterruptTime = kernel32.NewProc("QueryUnbiasedInterruptTime")
)

// healthFunc: GetTickCount64 считает время с загрузки вместе со сном и гибернацией
// (в том числе «быстрым запуском»), QueryUnbiasedInterruptTime — без них. Разница — время во сне.
func healthFunc(started time.Time) func() runner.Health {
	return func() runner.Health {
		now := time.Now()
		tick, _, _ := procGetTickCount64.Call()
		var unbiased uint64 // в единицах по 100 нс
		ok, _, _ := procQueryUnbiasedInterruptTime.Call(uintptr(unsafe.Pointer(&unbiased)))
		h := runner.Health{BootAt: now.Add(-time.Duration(tick) * time.Millisecond).Truncate(time.Second), StartedAt: started}
		if ok != 0 {
			if s := int64(tick)/1000 - int64(unbiased/10_000_000); s > 0 {
				h.SuspendedSeconds = s
			}
		}
		return h
	}
}

// ---------- прощание ----------

// Причину следующей остановки службы пишут наши же команды (install, uninstall, обновление),
// чтобы служба не сообщила о ней как об остановке вручную.
const stopReasonFile = "stop-reason"

func setStopReason(dir, reason string) {
	_ = os.WriteFile(filepath.Join(dir, stopReasonFile), []byte(reason), 0o600)
}

func takeStopReason(dir string) string {
	p := filepath.Join(dir, stopReasonFile)
	fi, err := os.Stat(p)
	if err != nil {
		return ""
	}
	b, _ := os.ReadFile(p)
	_ = os.Remove(p)
	// старше получаса — не наша остановка
	if time.Since(fi.ModTime()) > 30*time.Minute {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func goodbye(c *sender.Client, reason string, timeout time.Duration, l *log.Logger) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if err := c.Goodbye(ctx, reason); err != nil {
		l.Printf("прощание (%s) не отправлено: %v", reason, err)
	}
}

// goodbyeFromConfig — для команд вне службы (uninstall).
func goodbyeFromConfig(reason string) {
	cfg, err := config.Load(config.Dir())
	if err != nil || cfg.Validate() != nil {
		return
	}
	goodbye(sender.New(cfg.ServerURL, cfg.Token, Version), reason, 5*time.Second, log.New(io.Discard, "", 0))
}

// ---------- обновление ----------

func newUpdater(dir string, c *sender.Client, l *log.Logger) *update.Updater {
	return &update.Updater{Dir: dir, Current: Version, Source: c, Log: l, Apply: applyUpdate(dir, l)}
}

// applyUpdate кладёт новую сборку на место установленной (работающий exe можно переименовать)
// и запускает отдельным процессом «restart-service», который перезапустит службу.
func applyUpdate(dir string, l *log.Logger) func(exe string) error {
	return func(newExe string) error {
		target := filepath.Join(installDir(), exeName)
		old := target + ".old"
		_ = os.Remove(old)
		if err := os.Rename(target, old); err != nil {
			return fmt.Errorf("переименование %s: %w", target, err)
		}
		if err := copyFile(newExe, target); err != nil {
			_ = os.Remove(target)
			_ = os.Rename(old, target)
			return err
		}
		_ = os.Remove(newExe)
		setStopReason(dir, "update")
		cmd := exec.Command(target, "restart-service")
		flags := uint32(windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP)
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: flags | windows.CREATE_BREAKAWAY_FROM_JOB}
		err := cmd.Start()
		if err != nil {
			cmd = exec.Command(target, "restart-service")
			cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: flags}
			err = cmd.Start()
		}
		if err != nil {
			_ = os.Remove(target)
			_ = os.Rename(old, target)
			_ = os.Remove(filepath.Join(dir, stopReasonFile))
			return fmt.Errorf("запуск перезапуска службы: %w", err)
		}
		_ = cmd.Process.Release()
		l.Printf("новая сборка установлена, служба будет перезапущена")
		return nil
	}
}

func copyFile(from, to string) error {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.Create(to)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		return err
	}
	return dst.Close()
}

// restartService выполняется новой сборкой после замены файла: перезапускает службу и,
// если новая версия не держится запущенной, возвращает прежний exe.
func restartService() error {
	dir := config.Dir()
	_ = os.MkdirAll(filepath.Join(dir, "update"), 0o700)
	lf, _ := os.OpenFile(filepath.Join(dir, "update", "update.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if lf != nil {
		defer lf.Close()
	}
	l := log.New(lf, "", log.LstdFlags)
	m, err := mgr.Connect()
	if err != nil {
		l.Printf("нет доступа к службам: %v", err)
		return err
	}
	defer m.Disconnect()
	s, err := m.OpenService(serviceName)
	if err != nil {
		l.Printf("служба не найдена: %v", err)
		return err
	}
	defer s.Close()
	stopService(s)
	l.Printf("служба остановлена, запускаю версию %s", Version)
	if healthy(s, l) {
		l.Printf("версия %s работает", Version)
		return nil
	}
	target := filepath.Join(installDir(), exeName)
	l.Printf("версия %s не запустилась, возвращаю прежнюю", Version)
	stopService(s)
	if err := copyFile(target+".old", target); err != nil {
		l.Printf("откат не удался: %v", err)
	}
	update.MarkFailed(dir, Version, errors.New("служба не запустилась после обновления"))
	if err := s.Start(); err != nil {
		l.Printf("запуск прежней версии: %v", err)
	}
	return nil
}

// healthy запускает службу и проверяет, что она работает и через полминуты.
func healthy(s *mgr.Service, l *log.Logger) bool {
	if err := s.Start(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
		l.Printf("запуск: %v", err)
		return false
	}
	running := func() bool {
		q, err := s.Query()
		return err == nil && q.State == svc.Running
	}
	for deadline := time.Now().Add(60 * time.Second); !running(); {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(time.Second)
	}
	time.Sleep(30 * time.Second)
	return running()
}
