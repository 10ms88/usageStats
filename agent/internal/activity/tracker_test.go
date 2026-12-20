package activity

import (
	"testing"
	"time"
)

func TestTrackerCountsForegroundAndIdle(t *testing.T) {
	tr := NewTracker()
	t0 := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	at := func(sec int) time.Time { return t0.Add(time.Duration(sec) * time.Second) }

	tr.Observe(1, Sample{PID: 10, Title: "Minecraft"}, at(0))
	tr.Observe(1, Sample{PID: 10, Title: "Minecraft"}, at(2))
	tr.Observe(1, Sample{PID: 20, Title: "YouTube — Google Chrome"}, at(4))                 // 4 с Minecraft
	tr.Observe(1, Sample{PID: 20, Title: "YouTube — Google Chrome", IdleMs: 200000}, at(6)) // +2 с Chrome, дальше простой
	tr.Observe(1, Sample{PID: 20, Title: "YouTube — Google Chrome", IdleMs: 202000}, at(8)) // простой не считается
	tr.Observe(1, Sample{PID: 20, Title: "Учебник"}, at(60))                                // после простоя — тоже нет

	got := tr.Take(at(61))
	if got[10].Seconds != 4 || got[10].Current {
		t.Fatalf("minecraft: %+v", got[10])
	}
	if got[20].Seconds != 2 || !got[20].Current || got[20].Title != "Учебник" {
		t.Fatalf("chrome: %+v", got[20])
	}
	if again := tr.Take(at(62)); again[10].Seconds != 0 || again[20].Seconds != 0 || !again[20].Current {
		t.Fatalf("после Take счётчики не обнулились: %+v", again)
	}
	if stale := tr.Take(at(200)); stale[20].Current {
		t.Fatal("устаревший отсчёт не должен быть текущим окном")
	}
}

func TestTrackerCapsLongGaps(t *testing.T) {
	tr := NewTracker()
	t0 := time.Now()
	tr.Observe(1, Sample{PID: 5}, t0)
	tr.Observe(1, Sample{PID: 5}, t0.Add(5*time.Minute)) // помощник «спал» — засчитываем не больше MaxStep
	if got := tr.Take(t0.Add(5 * time.Minute)); got[5].Seconds != int(MaxStep/time.Second) {
		t.Fatalf("%+v", got[5])
	}
}

func TestTrackerTimePerTitle(t *testing.T) {
	tr := NewTracker()
	t0 := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	at := func(sec int) time.Time { return t0.Add(time.Duration(sec) * time.Second) }
	tr.Observe(1, Sample{PID: 7, Title: "кейкапы — Яндекс: нашлось 2 млн результатов"}, at(0))
	tr.Observe(1, Sample{PID: 7, Title: "Кейкапы купить на OZON"}, at(4))
	tr.Observe(1, Sample{PID: 7, Title: "Кейкапы купить на OZON"}, at(6))
	tr.Observe(1, Sample{PID: 7, Title: "Кейкапы купить на OZON"}, at(10))
	tr.Observe(1, Sample{PID: 7, Title: "кейкапы — Яндекс: нашлось 2 млн результатов"}, at(12))
	tr.Observe(1, Sample{PID: 7, Title: "x"}, at(14))
	got := tr.Take(at(14))[7]
	if got.Seconds != 14 || len(got.Titles) != 2 {
		t.Fatalf("%+v", got)
	}
	if got.Titles[0] != (TitleTime{"Кейкапы купить на OZON", 8}) || got.Titles[1] != (TitleTime{"кейкапы — Яндекс: нашлось 2 млн результатов", 6}) {
		t.Fatalf("%+v", got.Titles)
	}
}
