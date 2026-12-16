// Package buffer — очередь неотправленных снимков на диске.
// Каждый снимок — отдельный файл <seq>.json; отправка идёт от старых к новым.
// Снимки старше 7 дней и сверх 2000 штук удаляются (сервер их всё равно не примет).
package buffer

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	MaxAge   = 7 * 24 * time.Hour
	MaxCount = 2000
)

type Buffer struct{ dir string }

// Item — снимок в очереди.
type Item struct {
	Name string
	Path string
}

func Open(dir string) (*Buffer, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &Buffer{dir: dir}, nil
}

// Put сохраняет снимок с номером seq.
func (b *Buffer) Put(seq int64, data []byte) error {
	path := filepath.Join(b.dir, fmt.Sprintf("%020d.json", seq))
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// List возвращает снимки от старых к новым.
func (b *Buffer) List() ([]Item, error) {
	entries, err := os.ReadDir(b.dir)
	if err != nil {
		return nil, err
	}
	var items []Item
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		items = append(items, Item{Name: e.Name(), Path: filepath.Join(b.dir, e.Name())})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Name < items[j].Name })
	return items, nil
}

func (b *Buffer) Read(it Item) ([]byte, error) { return os.ReadFile(it.Path) }

func (b *Buffer) Remove(it Item) error {
	err := os.Remove(it.Path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// Prune удаляет устаревшие снимки и лишние сверх MaxCount (самые старые). Возвращает число удалённых.
func (b *Buffer) Prune(now time.Time) (int, error) {
	items, err := b.List()
	if err != nil {
		return 0, err
	}
	removed := 0
	keep := items[:0]
	for _, it := range items {
		info, err := os.Stat(it.Path)
		if err == nil && now.Sub(info.ModTime()) > MaxAge {
			if b.Remove(it) == nil {
				removed++
			}
			continue
		}
		keep = append(keep, it)
	}
	for len(keep) > MaxCount {
		if b.Remove(keep[0]) == nil {
			removed++
		}
		keep = keep[1:]
	}
	// недописанные временные файлы после сбоя питания
	tmps, _ := filepath.Glob(filepath.Join(b.dir, "*.tmp"))
	for _, t := range tmps {
		_ = os.Remove(t)
	}
	return removed, nil
}
