// Package update — автообновление агента: скачать новую сборку кусками, сверить размер
// и SHA-256 из ответа сервера, проверить, что файл запускается, и передать на установку.
package update

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/parentscontrol/agent/internal/sender"
)

// RetryAfter — после неудачи ту же версию не пробуем столько времени.
const RetryAfter = 6 * time.Hour

const maxSize = 64 << 20

var versionRe = regexp.MustCompile(`^\d+\.\d+\.\d+$`)

// Source — откуда качать (sender.Client).
type Source interface {
	Chunk(ctx context.Context, version string, offset int64) ([]byte, error)
}

type Updater struct {
	Dir     string // папка данных агента; сборки кладём в Dir\update
	Current string
	Source  Source
	Log     *log.Logger
	// Verify запускает скачанный файл и возвращает его версию (по умолчанию «<exe> version»).
	Verify func(ctx context.Context, exe string) (string, error)
	// Apply ставит проверенную сборку и перезапускает службу.
	Apply func(exe string) error
	Now   func() time.Time
}

type failure struct {
	Version string    `json:"version"`
	At      time.Time `json:"at"`
	Error   string    `json:"error"`
}

func (u *Updater) dir() string { return filepath.Join(u.Dir, "update") }

func (u *Updater) now() time.Time {
	if u.Now != nil {
		return u.Now()
	}
	return time.Now()
}

// MarkFailed запоминает неудачную версию (её же пишет откат после перезапуска).
func MarkFailed(dataDir, version string, err error) {
	_ = os.MkdirAll(filepath.Join(dataDir, "update"), 0o700)
	b, _ := json.Marshal(failure{Version: version, At: time.Now(), Error: err.Error()})
	_ = os.WriteFile(filepath.Join(dataDir, "update", "failed.json"), b, 0o600)
}

func (u *Updater) recentlyFailed(version string) bool {
	b, err := os.ReadFile(filepath.Join(u.dir(), "failed.json"))
	if err != nil {
		return false
	}
	var f failure
	return json.Unmarshal(b, &f) == nil && f.Version == version && u.now().Sub(f.At) < RetryAfter
}

// Check обновляет агент, если сервер предложил версию новее текущей. Ошибки пишет в журнал.
func (u *Updater) Check(ctx context.Context, info *sender.UpdateInfo) {
	if info == nil || info.Version == u.Current || u.recentlyFailed(info.Version) {
		return
	}
	u.Log.Printf("обновление %s → %s: скачиваю", u.Current, info.Version)
	exe, err := u.Download(ctx, info)
	if err == nil {
		u.Log.Printf("обновление %s скачано и проверено, устанавливаю", info.Version)
		err = u.Apply(exe)
		if err == nil {
			u.Current = info.Version // служба вот-вот перезапустится, повторно не ставим
		}
	}
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		u.Log.Printf("обновление %s не удалось: %v", info.Version, err)
		MarkFailed(u.Dir, info.Version, err)
	}
}

// Download скачивает и проверяет сборку; возвращает путь к exe в Dir\update.
func (u *Updater) Download(ctx context.Context, info *sender.UpdateInfo) (string, error) {
	if !versionRe.MatchString(info.Version) || len(info.SHA256) != 64 || info.Size <= 0 || info.Size > maxSize {
		return "", fmt.Errorf("некорректные сведения об обновлении: %+v", *info)
	}
	if err := os.MkdirAll(u.dir(), 0o700); err != nil {
		return "", err
	}
	var buf bytes.Buffer
	for int64(buf.Len()) < info.Size {
		part, err := u.Source.Chunk(ctx, info.Version, int64(buf.Len()))
		if err != nil {
			return "", err
		}
		if len(part) == 0 {
			return "", errors.New("сервер вернул пустой кусок")
		}
		buf.Write(part)
	}
	if int64(buf.Len()) != info.Size {
		return "", fmt.Errorf("размер %d вместо %d", buf.Len(), info.Size)
	}
	sum := sha256.Sum256(buf.Bytes())
	if !strings.EqualFold(hex.EncodeToString(sum[:]), info.SHA256) {
		return "", errors.New("контрольная сумма не совпала")
	}
	exe := filepath.Join(u.dir(), "usagestats-"+info.Version+".exe")
	if err := os.WriteFile(exe, buf.Bytes(), 0o700); err != nil {
		return "", err
	}
	verify := u.Verify
	if verify == nil {
		verify = runVersion
	}
	vctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	got, err := verify(vctx, exe)
	if err != nil {
		os.Remove(exe)
		return "", fmt.Errorf("новая сборка не запускается: %w", err)
	}
	if got != info.Version {
		os.Remove(exe)
		return "", fmt.Errorf("сборка сообщает версию %q вместо %s", got, info.Version)
	}
	return exe, nil
}

func runVersion(ctx context.Context, exe string) (string, error) {
	out, err := exec.CommandContext(ctx, exe, "version").Output()
	return strings.TrimSpace(string(out)), err
}
