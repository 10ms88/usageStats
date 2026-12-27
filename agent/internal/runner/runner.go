// Package runner — основной цикл агента: раз в интервал снять процессы,
// положить снимок в буфер на диске и отправить всё, что накопилось.
package runner

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"time"

	"github.com/parentscontrol/agent/internal/activity"
	"github.com/parentscontrol/agent/internal/buffer"
	"github.com/parentscontrol/agent/internal/collector"
	"github.com/parentscontrol/agent/internal/config"
	"github.com/parentscontrol/agent/internal/sender"
)

// Protocol — версия формата снимка (docs/protocol.md).
const Protocol = 1

// Snapshot — тело POST /api/v1/snapshots.
type Snapshot struct {
	Protocol     int                 `json:"protocol"`
	DeviceID     string              `json:"device_id"`
	AgentVersion string              `json:"agent_version"`
	CollectedAt  string              `json:"collected_at"`
	Seq          int64               `json:"seq"`
	Sessions     []collector.Session `json:"sessions"`
	Processes    []collector.Process `json:"processes"`
	// здоровье (0.4.0): по ним сервер отличает выключение и сон от остановки службы
	BootAt           string `json:"boot_at,omitempty"`
	AgentStartedAt   string `json:"agent_started_at,omitempty"`
	SuspendedSeconds int64  `json:"suspended_seconds,omitempty"`
}

// Health — время загрузки Windows, запуска агента и секунды во сне с загрузки.
type Health struct {
	BootAt           time.Time
	StartedAt        time.Time
	SuspendedSeconds int64
}

type Sender interface {
	Send(ctx context.Context, body []byte) error
}

type Runner struct {
	Dir     string // папка данных: state.json для seq
	Config  *config.Config
	Version string
	Collect func() (*collector.Result, error)
	Sender  Sender
	Buffer  *buffer.Buffer
	// Activity — активность окон с прошлого снимка по PID (nil — помощника нет).
	Activity func(now time.Time) map[uint32]activity.Usage
	Log      *log.Logger
	Now      func() time.Time
	// Health — сведения о загрузке и сне (nil — не сообщать).
	Health func() Health
	// AfterFlush вызывается после каждой отправки очереди (проверка обновления).
	AfterFlush func(ctx context.Context)

	authWarned bool
}

// Run работает до отмены ctx: первый снимок сразу, затем по таймеру.
func (r *Runner) Run(ctx context.Context) {
	r.Tick(ctx)
	t := time.NewTicker(r.Config.Interval())
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			r.Tick(ctx)
		}
	}
}

// Tick — один цикл: снимок в буфер и отправка очереди.
func (r *Runner) Tick(ctx context.Context) {
	if err := r.Capture(); err != nil {
		r.Log.Printf("снимок: %v", err)
	}
	if n, err := r.Buffer.Prune(r.now()); err != nil {
		r.Log.Printf("очистка буфера: %v", err)
	} else if n > 0 {
		r.Log.Printf("из буфера удалено устаревших снимков: %d", n)
	}
	sent, err := r.Flush(ctx)
	if err != nil {
		r.Log.Printf("отправка: %v (отправлено %d, остальное уйдёт позже)", err, sent)
	}
	if r.AfterFlush != nil && ctx.Err() == nil {
		r.AfterFlush(ctx)
	}
}

// Capture собирает процессы и кладёт снимок в буфер.
func (r *Runner) Capture() error {
	res, err := r.Collect()
	if err != nil {
		return err
	}
	if r.Activity != nil {
		ApplyActivity(res, r.Activity(r.now()))
	}
	seq, err := config.NextSeq(r.Dir)
	if err != nil {
		return err
	}
	body, err := r.Build(res, seq)
	if err != nil {
		return err
	}
	return r.Buffer.Put(seq, body)
}

// ApplyActivity переносит активность окон в список процессов.
func ApplyActivity(res *collector.Result, usage map[uint32]activity.Usage) {
	for i := range res.Processes {
		p := &res.Processes[i]
		u, ok := usage[p.PID]
		if !ok {
			continue
		}
		p.ForegroundSeconds = u.Seconds
		p.Foreground = u.Current
		p.WindowTitle = u.Title
		p.Titles = nil
		for _, t := range u.Titles {
			p.Titles = append(p.Titles, collector.TitleTime{Title: t.Title, Seconds: t.Seconds})
		}
	}
}

// Build формирует JSON снимка.
func (r *Runner) Build(res *collector.Result, seq int64) ([]byte, error) {
	s := Snapshot{
		Protocol:     Protocol,
		DeviceID:     r.Config.DeviceID,
		AgentVersion: r.Version,
		CollectedAt:  r.now().Format(time.RFC3339),
		Seq:          seq,
		Sessions:     res.Sessions,
		Processes:    res.Processes,
	}
	if r.Health != nil {
		h := r.Health()
		s.BootAt = h.BootAt.Format(time.RFC3339)
		s.AgentStartedAt = h.StartedAt.Format(time.RFC3339)
		s.SuspendedSeconds = h.SuspendedSeconds
	}
	if s.Sessions == nil {
		s.Sessions = []collector.Session{}
	}
	if s.Processes == nil {
		s.Processes = []collector.Process{}
	}
	return json.Marshal(s)
}

// Flush отправляет снимки из буфера от старых к новым и останавливается на первой сетевой ошибке.
func (r *Runner) Flush(ctx context.Context) (int, error) {
	items, err := r.Buffer.List()
	if err != nil {
		return 0, err
	}
	sent := 0
	for _, it := range items {
		if ctx.Err() != nil {
			return sent, ctx.Err()
		}
		body, err := r.Buffer.Read(it)
		if err != nil {
			_ = r.Buffer.Remove(it)
			continue
		}
		err = r.Sender.Send(ctx, body)
		switch {
		case err == nil:
			r.authWarned = false
			_ = r.Buffer.Remove(it)
			sent++
		case errors.Is(err, sender.ErrRejected):
			r.Log.Printf("снимок %s отброшен: %v", it.Name, err)
			_ = r.Buffer.Remove(it)
		case errors.Is(err, sender.ErrUnauthorized):
			if !r.authWarned {
				r.Log.Printf("%v — снимки копятся в буфере; переустановите агент с новым кодом", err)
				r.authWarned = true
			}
			return sent, nil
		default:
			return sent, err
		}
	}
	return sent, nil
}

func (r *Runner) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}
