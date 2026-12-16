package buffer

import (
	"os"
	"testing"
	"time"
)

func TestOrderAndPrune(t *testing.T) {
	b, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, seq := range []int64{10, 2, 1000} {
		if err := b.Put(seq, []byte(`{}`)); err != nil {
			t.Fatal(err)
		}
	}
	items, _ := b.List()
	if len(items) != 3 || items[0].Name != "00000000000000000002.json" || items[2].Name != "00000000000000001000.json" {
		t.Fatalf("порядок: %+v", items)
	}
	old := time.Now().Add(-8 * 24 * time.Hour)
	if err := os.Chtimes(items[0].Path, old, old); err != nil {
		t.Fatal(err)
	}
	n, err := b.Prune(time.Now())
	if err != nil || n != 1 {
		t.Fatalf("Prune = %d, %v", n, err)
	}
	items, _ = b.List()
	if len(items) != 2 {
		t.Fatalf("осталось %d", len(items))
	}
}

func TestPruneMaxCount(t *testing.T) {
	b, _ := Open(t.TempDir())
	for seq := int64(1); seq <= MaxCount+5; seq++ {
		_ = b.Put(seq, []byte(`{}`))
	}
	n, _ := b.Prune(time.Now())
	items, _ := b.List()
	if n != 5 || len(items) != MaxCount || items[0].Name != "00000000000000000006.json" {
		t.Fatalf("удалено %d, осталось %d, первый %s", n, len(items), items[0].Name)
	}
}
