package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log"
	"os"
	"testing"

	"github.com/parentscontrol/agent/internal/sender"
)

type src struct {
	data  []byte
	calls int
}

func (s *src) Chunk(_ context.Context, _ string, off int64) ([]byte, error) {
	s.calls++
	end := off + 1000
	if end > int64(len(s.data)) {
		end = int64(len(s.data))
	}
	return s.data[off:end], nil
}

func newUpdater(t *testing.T, data []byte, version string) (*Updater, *string) {
	applied := new(string)
	return &Updater{
		Dir:     t.TempDir(),
		Current: "0.3.0",
		Source:  &src{data: data},
		Log:     log.New(io.Discard, "", 0),
		Verify:  func(context.Context, string) (string, error) { return version, nil },
		Apply:   func(exe string) error { *applied = exe; return nil },
	}, applied
}

func info(data []byte) *sender.UpdateInfo {
	sum := sha256.Sum256(data)
	return &sender.UpdateInfo{Version: "0.4.0", SHA256: hex.EncodeToString(sum[:]), Size: int64(len(data))}
}

func TestCheckDownloadsVerifiesAndApplies(t *testing.T) {
	data := make([]byte, 3500)
	for i := range data {
		data[i] = byte(i)
	}
	u, applied := newUpdater(t, data, "0.4.0")
	u.Check(context.Background(), info(data))
	if *applied == "" {
		t.Fatal("обновление не применено")
	}
	got, _ := os.ReadFile(*applied)
	if string(got) != string(data) {
		t.Fatal("файл скачан неверно")
	}
	if u.Source.(*src).calls != 4 {
		t.Fatalf("кусков: %d", u.Source.(*src).calls)
	}
}

func TestBadChecksumIsRejectedAndRemembered(t *testing.T) {
	data := []byte("new build")
	u, applied := newUpdater(t, data, "0.4.0")
	i := info(data)
	i.SHA256 = hex.EncodeToString(make([]byte, 32))
	u.Check(context.Background(), i)
	if *applied != "" {
		t.Fatal("применена сборка с неверной суммой")
	}
	// повтор той же версии откладывается
	s := u.Source.(*src)
	before := s.calls
	u.Check(context.Background(), info(data))
	if s.calls != before {
		t.Fatal("неудачная версия скачивается снова сразу")
	}
}

func TestWrongVersionInsideBuild(t *testing.T) {
	data := []byte("build")
	u, applied := newUpdater(t, data, "0.3.9")
	if _, err := u.Download(context.Background(), info(data)); err == nil {
		t.Fatal("ожидалась ошибка версии")
	}
	u.Apply = func(string) error { return errors.New("x") }
	if *applied != "" {
		t.Fatal("применено")
	}
}
