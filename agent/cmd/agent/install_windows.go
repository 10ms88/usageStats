//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/parentscontrol/agent/internal/buffer"
	"github.com/parentscontrol/agent/internal/config"
	"github.com/parentscontrol/agent/internal/sender"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// Только SYSTEM и администраторы: ребёнок без прав администратора не прочитает токен и не изменит настройки.
const protectedSDDL = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"

func install(server, code string) error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("нужны права администратора (запустите командную строку от имени администратора): %w", err)
	}
	defer m.Disconnect()

	dir := config.Dir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := protect(dir); err != nil {
		return fmt.Errorf("права на %s: %w", dir, err)
	}
	migrateLegacy(m, dir)

	cfg, _ := config.Load(dir)
	switch {
	case code != "":
		if err := config.ValidateServerURL(server); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		reg, err := sender.Register(ctx, server, code, Version)
		if err != nil {
			return err
		}
		cfg = &config.Config{ServerURL: server, DeviceID: reg.DeviceID, Token: reg.Token}
		if err := config.Save(dir, cfg); err != nil {
			return err
		}
		if err := config.ResetSeq(dir); err != nil {
			return err
		}
		// старые снимки принадлежали прежнему устройству
		if items, err := clearBuffer(dir); err == nil && items > 0 {
			fmt.Printf("Удалено неотправленных снимков прежнего подключения: %d\n", items)
		}
		fmt.Printf("Компьютер подключён как «%s»\n", reg.Name)
	case cfg != nil && cfg.Validate() == nil:
		fmt.Println("Используются сохранённые настройки подключения")
	default:
		return errors.New("укажите -server и -code (код выдаёт страница родителя, вкладка «Компьютеры»)")
	}

	// останавливаем старую службу, чтобы можно было заменить exe
	if s, err := m.OpenService(serviceName); err == nil {
		setStopReason(dir, "update")
		stopService(s)
		s.Close()
	}
	target, err := copySelf()
	if err != nil {
		return err
	}

	s, err := m.OpenService(serviceName)
	if err != nil {
		s, err = m.CreateService(serviceName, target, mgr.Config{
			DisplayName:  serviceDisplay,
			Description:  serviceDesc,
			StartType:    mgr.StartAutomatic,
			ErrorControl: mgr.ErrorNormal,
		})
		if err != nil {
			return fmt.Errorf("создание службы: %w", err)
		}
	} else {
		c, err := s.Config()
		if err == nil {
			c.BinaryPathName = `"` + target + `"`
			c.StartType = mgr.StartAutomatic
			c.DisplayName = serviceDisplay
			c.Description = serviceDesc
			err = s.UpdateConfig(c)
		}
		if err != nil {
			s.Close()
			return fmt.Errorf("обновление службы: %w", err)
		}
	}
	defer s.Close()
	// если службу убьют или она упадёт — перезапуск через минуту
	_ = s.SetRecoveryActions([]mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: time.Minute},
		{Type: mgr.ServiceRestart, Delay: time.Minute},
		{Type: mgr.ServiceRestart, Delay: 5 * time.Minute},
	}, uint32((24 * time.Hour).Seconds()))
	if err := s.Start(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
		return fmt.Errorf("запуск службы: %w", err)
	}
	fmt.Printf("Служба %s установлена и запущена (%s).\nЖурнал: %s\n", serviceName, target, filepath.Join(dir, logName))
	return nil
}

func uninstall(purge bool) error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("нужны права администратора: %w", err)
	}
	defer m.Disconnect()
	s, err := m.OpenService(serviceName)
	if err == nil {
		// родитель узнает об удалении сразу, а служба при остановке не сообщит «остановили вручную»
		goodbyeFromConfig("uninstall")
		setStopReason(config.Dir(), "uninstall")
		stopService(s)
		if err := s.Delete(); err != nil {
			s.Close()
			return fmt.Errorf("удаление службы: %w", err)
		}
		s.Close()
		fmt.Println("Служба удалена")
	} else {
		fmt.Println("Служба не установлена")
	}
	if purge {
		if err := os.RemoveAll(config.Dir()); err != nil {
			return err
		}
		fmt.Println("Настройки и буфер удалены:", config.Dir())
	}
	fmt.Println("Файл программы можно удалить вручную:", installDir())
	return nil
}

func status() error {
	dir := config.Dir()
	cfg, err := config.Load(dir)
	if err != nil {
		fmt.Println("Настройки: нет (агент не подключён)")
	} else {
		fmt.Printf("Сервер: %s\nУстройство: %s\nИнтервал: %s\n", cfg.ServerURL, cfg.DeviceID, cfg.Interval())
	}
	if buf, err := buffer.Open(filepath.Join(dir, "buffer")); err == nil {
		items, _ := buf.List()
		fmt.Printf("Снимков в очереди: %d\n", len(items))
	}
	m, err := mgr.Connect()
	if err != nil {
		fmt.Println("Служба: нет доступа (нужны права администратора)")
		return nil
	}
	defer m.Disconnect()
	s, err := m.OpenService(serviceName)
	if err != nil {
		fmt.Println("Служба: не установлена")
		return nil
	}
	defer s.Close()
	q, err := s.Query()
	if err != nil {
		return err
	}
	names := map[svc.State]string{svc.Stopped: "остановлена", svc.StartPending: "запускается", svc.StopPending: "останавливается", svc.Running: "работает"}
	fmt.Printf("Служба: %s\n", names[q.State])
	return nil
}

func stopService(s *mgr.Service) {
	q, err := s.Control(svc.Stop)
	if err != nil {
		return
	}
	for deadline := time.Now().Add(30 * time.Second); q.State != svc.Stopped && time.Now().Before(deadline); {
		time.Sleep(300 * time.Millisecond)
		if q, err = s.Query(); err != nil {
			return
		}
	}
}

func installDir() string {
	pf := os.Getenv("ProgramFiles")
	if pf == "" {
		pf = `C:\Program Files`
	}
	return filepath.Join(pf, "UsageStats")
}

// copySelf кладёт exe в Program Files, куда у обычного пользователя нет прав на запись.
func copySelf() (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	dir := installDir()
	target := filepath.Join(dir, exeName)
	if strings.EqualFold(filepath.Clean(self), filepath.Clean(target)) {
		return target, nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	src, err := os.Open(self)
	if err != nil {
		return "", err
	}
	defer src.Close()
	tmp := target + ".new"
	dst, err := os.Create(tmp)
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		return "", err
	}
	if err := dst.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, target); err != nil {
		return "", fmt.Errorf("замена %s: %w", target, err)
	}
	return target, nil
}

func protect(dir string) error {
	sd, err := windows.SecurityDescriptorFromString(protectedSDDL)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
}

func clearBuffer(dir string) (int, error) {
	buf, err := buffer.Open(filepath.Join(dir, "buffer"))
	if err != nil {
		return 0, err
	}
	items, err := buf.List()
	if err != nil {
		return 0, err
	}
	for _, it := range items {
		_ = buf.Remove(it)
	}
	return len(items), nil
}

// migrateLegacy переносит установку со старым названием (ParentsControlAgent, до 0.3.0):
// останавливает и удаляет старую службу, переносит настройки и неотправленные снимки, удаляет старые папки.
func migrateLegacy(m *mgr.Mgr, dir string) {
	if s, err := m.OpenService(legacyServiceName); err == nil {
		stopService(s)
		if err := s.Delete(); err == nil {
			fmt.Println("Старая служба", legacyServiceName, "удалена")
		}
		s.Close()
	}
	oldData := filepath.Join(filepath.Dir(dir), legacyDirName)
	if _, err := os.Stat(oldData); err != nil || strings.EqualFold(oldData, dir) {
		return
	}
	if _, err := config.Load(dir); err != nil {
		for _, name := range []string{"config.json", "state.json"} {
			if data, err := os.ReadFile(filepath.Join(oldData, name)); err == nil {
				_ = os.WriteFile(filepath.Join(dir, name), data, 0o600)
			}
		}
		if entries, err := os.ReadDir(filepath.Join(oldData, "buffer")); err == nil {
			_ = os.MkdirAll(filepath.Join(dir, "buffer"), 0o700)
			for _, e := range entries {
				_ = os.Rename(filepath.Join(oldData, "buffer", e.Name()), filepath.Join(dir, "buffer", e.Name()))
			}
		}
		fmt.Println("Подключение перенесено из", oldData)
	}
	_ = os.RemoveAll(oldData)
	_ = os.RemoveAll(filepath.Join(filepath.Dir(installDir()), legacyDirName))
}
