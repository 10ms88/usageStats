package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"testing"
	"time"

	"github.com/parentscontrol/agent/internal/activity"
	"github.com/parentscontrol/agent/internal/buffer"
	"github.com/parentscontrol/agent/internal/collector"
	"github.com/parentscontrol/agent/internal/config"
	"github.com/parentscontrol/agent/internal/sender"
)

type fakeSender struct {
	err  error
	got  []Snapshot
	fail int // сколько первых вызовов вернуть err
}

func (f *fakeSender) Send(_ context.Context, body []byte) error {
	if f.fail > 0 {
		f.fail--
		return f.err
	}
	var s Snapshot
	if err := json.Unmarshal(body, &s); err != nil {
		return err
	}
	f.got = append(f.got, s)
	return nil
}

func newRunner(t *testing.T, s Sender) *Runner {
	dir := t.TempDir()
	buf, err := buffer.Open(dir + "/buffer")
	if err != nil {
		t.Fatal(err)
	}
	return &Runner{
		Dir:     dir,
		Config:  &config.Config{ServerURL: "https://x", DeviceID: "dev-1", Token: "t"},
		Version: "0.1.0",
		Collect: func() (*collector.Result, error) {
			return &collector.Result{
				Sessions:  []collector.Session{{SessionID: 1, User: `PC\Sasha`, State: "active"}},
				Processes: []collector.Process{{PID: 10, Name: "chrome.exe", SessionID: 1, Product: "Google Chrome"}},
			}, nil
		},
		Sender: s,
		Buffer: buf,
		Log:    log.New(io.Discard, "", 0),
		Now:    func() time.Time { return time.Date(2026, 12, 16, 11, 25, 0, 0, time.FixedZone("MSK", 3*3600)) },
	}
}

func TestTickSendsSnapshot(t *testing.T) {
	s := &fakeSender{}
	r := newRunner(t, s)
	r.Tick(context.Background())
	if len(s.got) != 1 {
		t.Fatalf("отправлено %d", len(s.got))
	}
	got := s.got[0]
	if got.Protocol != 1 || got.DeviceID != "dev-1" || got.Seq != 1 || got.CollectedAt != "2026-12-16T11:25:00+03:00" || got.Processes[0].Product != "Google Chrome" {
		t.Fatalf("снимок: %+v", got)
	}
	if items, _ := r.Buffer.List(); len(items) != 0 {
		t.Fatalf("буфер не пуст: %d", len(items))
	}
}

func TestNetworkErrorKeepsBufferInOrder(t *testing.T) {
	s := &fakeSender{err: fmt.Errorf("нет сети"), fail: 2}
	r := newRunner(t, s)
	r.Tick(context.Background()) // seq 1 — ошибка
	r.Tick(context.Background()) // seq 1 снова ошибка, seq 2 ждёт
	if items, _ := r.Buffer.List(); len(items) != 2 {
		t.Fatalf("в буфере %d", len(items))
	}
	r.Tick(context.Background()) // сеть появилась: уходят 1, 2, 3
	if len(s.got) != 3 || s.got[0].Seq != 1 || s.got[2].Seq != 3 {
		t.Fatalf("порядок: %+v", s.got)
	}
}

func TestRejectedSnapshotIsDropped(t *testing.T) {
	s := &fakeSender{err: fmt.Errorf("%w: плохо", sender.ErrRejected), fail: 1}
	r := newRunner(t, s)
	r.Tick(context.Background())
	if items, _ := r.Buffer.List(); len(items) != 0 || len(s.got) != 0 {
		t.Fatalf("буфер %d, отправлено %d", len(items), len(s.got))
	}
}

func TestUnauthorizedKeepsSnapshots(t *testing.T) {
	s := &fakeSender{err: fmt.Errorf("%w", sender.ErrUnauthorized), fail: 100}
	r := newRunner(t, s)
	r.Tick(context.Background())
	r.Tick(context.Background())
	if items, _ := r.Buffer.List(); len(items) != 2 {
		t.Fatalf("буфер %d", len(items))
	}
}

func TestCollectErrorStillFlushes(t *testing.T) {
	s := &fakeSender{}
	r := newRunner(t, s)
	_ = r.Buffer.Put(7, []byte(`{"seq":7}`))
	r.Collect = func() (*collector.Result, error) { return nil, errors.New("сбой") }
	r.Tick(context.Background())
	if len(s.got) != 1 || s.got[0].Seq != 7 {
		t.Fatalf("%+v", s.got)
	}
}

func TestActivityGoesIntoSnapshot(t *testing.T) {
	s := &fakeSender{}
	r := newRunner(t, s)
	r.Activity = func(time.Time) map[uint32]activity.Usage {
		return map[uint32]activity.Usage{10: {Seconds: 240, Title: "YouTube — Google Chrome", Current: true}}
	}
	r.Tick(context.Background())
	p := s.got[0].Processes[0]
	if p.ForegroundSeconds != 240 || !p.Foreground || p.WindowTitle != "YouTube — Google Chrome" {
		t.Fatalf("%+v", p)
	}
}

func TestBuildHealth(t *testing.T) {
	r := newRunner(t, &fakeSender{})
	boot := time.Date(2026, 12, 16, 8, 0, 0, 0, time.UTC)
	r.Health = func() Health { return Health{BootAt: boot, StartedAt: boot.Add(time.Minute), SuspendedSeconds: 42} }
	res, _ := r.Collect()
	body, err := r.Build(res, 1)
	if err != nil {
		t.Fatal(err)
	}
	var s Snapshot
	_ = json.Unmarshal(body, &s)
	if s.BootAt != "2026-12-16T08:00:00Z" || s.AgentStartedAt != "2026-12-16T08:01:00Z" || s.SuspendedSeconds != 42 {
		t.Fatalf("здоровье: %+v", s)
	}
}
