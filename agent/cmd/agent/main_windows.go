//go:build windows

// usagestats — служба Windows, которая раз в 5 минут отправляет на сервер список запущенных программ.
//
//	usagestats.exe install -server https://<api-gateway> -code ABCD-2345   установить и запустить службу (от администратора)
//	usagestats.exe uninstall [-purge]                                       остановить и удалить службу (-purge: и данные)
//	usagestats.exe status                                                    состояние службы и очереди
//	usagestats.exe once                                                      показать снимок, ничего не отправляя
//	usagestats.exe run                                                       запуск в консоли (служба запускает его сама)
//	usagestats.exe helper                                                    помощник в сеансе пользователя (запускает служба)
//	usagestats.exe version                                                   версия агента
//	usagestats.exe restart-service                                           перезапуск службы после автообновления (запускает служба)
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/parentscontrol/agent/internal/activity"
	"github.com/parentscontrol/agent/internal/buffer"
	"github.com/parentscontrol/agent/internal/collector"
	"github.com/parentscontrol/agent/internal/config"
	"github.com/parentscontrol/agent/internal/runner"
	"github.com/parentscontrol/agent/internal/sender"
	"golang.org/x/sys/windows/svc"
)

// Version подставляется при сборке: -ldflags "-X main.Version=0.1.0".
var Version = "0.5.0"

const (
	serviceName    = "UsageStats"
	serviceDisplay = "Usage Stats"
	serviceDesc    = "Собирает статистику использования программ."
	exeName        = "usagestats.exe"

	// прежние имена (до 0.3.0): install переносит подключение и убирает старую службу
	legacyServiceName = "ParentsControlAgent"
	legacyDirName     = "ParentsControl"
)

func usage() {
	fmt.Fprintf(os.Stderr, `usagestats %s — Usage Stats, статистика использования программ

  usagestats.exe install -server https://<адрес сервера> -code <код со страницы родителя>
  usagestats.exe uninstall [-purge]
  usagestats.exe status
  usagestats.exe once
  usagestats.exe run
`, Version)
}

func main() {
	isService, err := svc.IsWindowsService()
	if err != nil {
		fatal(err)
	}
	if isService {
		runService()
		return
	}
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	cmd, args := os.Args[1], os.Args[2:]
	switch cmd {
	case "install":
		fs := flag.NewFlagSet("install", flag.ExitOnError)
		server := fs.String("server", "", "адрес сервера (https://...)")
		code := fs.String("code", "", "одноразовый код подключения со страницы родителя")
		_ = fs.Parse(args)
		err = install(config.NormalizeServerURL(*server), *code)
	case "uninstall":
		fs := flag.NewFlagSet("uninstall", flag.ExitOnError)
		purge := fs.Bool("purge", false, "удалить и настройки с буфером снимков")
		_ = fs.Parse(args)
		err = uninstall(*purge)
	case "status":
		err = status()
	case "once":
		err = once()
	case "run":
		err = runConsole()
	case "version":
		fmt.Println(Version)
	case "restart-service":
		err = restartService()
	case "helper":
		// служба читает вывод помощника; при остановке службы запись падает и помощник завершается
		err = activity.RunHelper(os.Stdout)
	default:
		usage()
		os.Exit(2)
	}
	if err != nil {
		fatal(err)
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "Ошибка:", err)
	os.Exit(1)
}

// newRunner собирает агент из настроек в папке данных.
func newRunner(dir string, logf *rotatingLog) (*runner.Runner, error) {
	cfg, err := config.Load(dir)
	if err != nil {
		return nil, fmt.Errorf("нет настроек в %s: %w", dir, err)
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	buf, err := buffer.Open(filepath.Join(dir, "buffer"))
	if err != nil {
		return nil, err
	}
	col := collector.New()
	return &runner.Runner{
		Dir:     dir,
		Config:  cfg,
		Version: Version,
		Collect: col.Collect,
		Sender:  sender.New(cfg.ServerURL, cfg.Token, Version),
		Buffer:  buf,
		Log:     logf.Logger(),
	}, nil
}

// ---------- служба ----------

const pbtAPMSuspend = 4 // PBT_APMSUSPEND: система уходит в сон

type service struct{}

func (service) Execute(_ []string, req <-chan svc.ChangeRequest, st chan<- svc.Status) (bool, uint32) {
	st <- svc.Status{State: svc.StartPending}
	dir := config.Dir()
	logf := openLog(dir)
	defer logf.Close()
	r, err := newRunner(dir, logf)
	if err != nil {
		logf.Logger().Printf("запуск невозможен: %v", err)
		return true, 1
	}
	started := time.Now()
	r.Health = healthFunc(started)
	client := r.Sender.(*sender.Client)
	updater := newUpdater(dir, client, r.Log)
	r.AfterFlush = func(ctx context.Context) { updater.Check(ctx, client.Update) }
	ctx, cancel := context.WithCancel(context.Background())
	if exe, err := os.Executable(); err == nil {
		tracker := activity.NewTracker()
		r.Activity = tracker.Take
		sup := &activity.Supervisor{Exe: exe, Tracker: tracker, Log: r.Log}
		go sup.Run(ctx)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.Run(ctx)
	}()
	logf.Logger().Printf("служба запущена, версия %s, интервал %s", Version, r.Config.Interval())
	accepts := svc.AcceptStop | svc.AcceptShutdown | svc.AcceptPreShutdown | svc.AcceptPowerEvent
	st <- svc.Status{State: svc.Running, Accepts: accepts}
	for c := range req {
		switch c.Cmd {
		case svc.Interrogate:
			st <- c.CurrentStatus
		case svc.PowerEvent:
			// компьютер засыпает: успеваем сказать об этом за пару секунд, не задерживая сон
			if c.EventType == pbtAPMSuspend {
				go goodbye(client, "sleep", 2*time.Second, r.Log)
			}
		case svc.Stop, svc.Shutdown, svc.PreShutdown:
			st <- svc.Status{State: svc.StopPending}
			reason := "shutdown"
			if c.Cmd == svc.Stop {
				reason = takeStopReason(dir)
				if reason == "" {
					reason = "stop"
				}
			}
			// об удалении уже сообщила команда uninstall
			if reason != "uninstall" {
				goodbye(client, reason, 5*time.Second, r.Log)
			}
			logf.Logger().Printf("остановка службы: %s", reason)
			cancel()
			select {
			case <-done:
			case <-time.After(20 * time.Second):
			}
			logf.Logger().Printf("служба остановлена")
			return false, 0
		}
	}
	cancel()
	return false, 0
}

func runService() {
	if err := svc.Run(serviceName, service{}); err != nil {
		logf := openLog(config.Dir())
		logf.Logger().Printf("svc.Run: %v", err)
		logf.Close()
	}
}

func runConsole() error {
	dir := config.Dir()
	logf := openLog(dir)
	logf.alsoStdout = true
	defer logf.Close()
	r, err := newRunner(dir, logf)
	if err != nil {
		return err
	}
	fmt.Println("Агент работает в консоли, Ctrl+C — выход")
	ctx, cancel := signalContext()
	defer cancel()
	r.Run(ctx)
	return nil
}

func once() error {
	res, err := collector.New().Collect()
	if err != nil {
		return err
	}
	cfg, _ := config.Load(config.Dir())
	if cfg == nil {
		cfg = &config.Config{DeviceID: "(не подключён)"}
	}
	r := &runner.Runner{Config: cfg, Version: Version}
	body, err := r.Build(res, 0)
	if err != nil {
		return err
	}
	var pretty any
	_ = json.Unmarshal(body, &pretty)
	out, _ := json.MarshalIndent(pretty, "", "  ")
	fmt.Println(string(out))
	fmt.Fprintf(os.Stderr, "Процессов: %d, сеансов: %d\n", len(res.Processes), len(res.Sessions))
	return nil
}
