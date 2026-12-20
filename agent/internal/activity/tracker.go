// Package activity считает, какая программа была на переднем плане и сколько времени.
// Данные приходят от помощника, запущенного в сеансе пользователя (usagestats.exe helper):
// раз в пару секунд он сообщает процесс активного окна, заголовок и время без ввода.
package activity

import (
	"sort"
	"sync"
	"time"
)

const (
	// IdleLimit — после стольких секунд без мыши и клавиатуры время не засчитывается.
	IdleLimit = 2 * time.Minute
	// MaxStep — один отсчёт помощника покрывает не больше этого (помощник мог зависнуть).
	MaxStep = 10 * time.Second
	// Fresh — отсчёт старше этого не считается «текущим» окном.
	Fresh = 30 * time.Second
	// MaxTitle — заголовок окна обрезается до стольких символов.
	MaxTitle = 512
	// MaxTitles — сколько заголовков с наибольшим временем сообщать по одному процессу за снимок.
	MaxTitles = 20
)

// Sample — одно сообщение помощника.
type Sample struct {
	PID    uint32 `json:"pid"`
	Title  string `json:"title,omitempty"`
	IdleMs uint32 `json:"idle_ms"`
}

// Usage — активность процесса за интервал между снимками.
type Usage struct {
	Seconds int
	Title   string
	Current bool // окно активно прямо сейчас
	// Titles — сколько секунд было активным окно с каждым заголовком (вкладки браузера), больше времени — раньше.
	Titles []TitleTime
}

// TitleTime — активное время окна с одним заголовком.
type TitleTime struct {
	Title   string
	Seconds int
}

type sessionState struct {
	last   Sample
	lastAt time.Time
}

type Tracker struct {
	mu       sync.Mutex
	sessions map[uint32]*sessionState
	usage    map[uint32]*acc
}

type acc struct {
	dur    time.Duration
	title  string
	titles map[string]time.Duration
}

func NewTracker() *Tracker {
	return &Tracker{sessions: map[uint32]*sessionState{}, usage: map[uint32]*acc{}}
}

// Observe учитывает отсчёт помощника из сеанса session, полученный в момент at.
// Время между двумя отсчётами засчитывается окну из предыдущего отсчёта.
func (t *Tracker) Observe(session uint32, s Sample, at time.Time) {
	s.Title = truncate(s.Title, MaxTitle)
	t.mu.Lock()
	defer t.mu.Unlock()
	st := t.sessions[session]
	if st == nil {
		st = &sessionState{}
		t.sessions[session] = st
	} else if active(st.last) {
		step := at.Sub(st.lastAt)
		if step > MaxStep {
			step = MaxStep
		}
		if step > 0 {
			a := t.usage[st.last.PID]
			if a == nil {
				a = &acc{titles: map[string]time.Duration{}}
				t.usage[st.last.PID] = a
			}
			a.dur += step
			a.title = st.last.Title
			if st.last.Title != "" {
				a.titles[st.last.Title] += step
			}
		}
	}
	st.last, st.lastAt = s, at
}

// Forget убирает сеанс (помощник завершился).
func (t *Tracker) Forget(session uint32) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.sessions, session)
}

// Take возвращает активность по процессам с прошлого вызова и обнуляет счётчики.
func (t *Tracker) Take(now time.Time) map[uint32]Usage {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := map[uint32]Usage{}
	for pid, a := range t.usage {
		sec := int(a.dur.Round(time.Second) / time.Second)
		if sec > 0 {
			out[pid] = Usage{Seconds: sec, Title: a.title, Titles: topTitles(a.titles)}
		}
	}
	for _, st := range t.sessions {
		if active(st.last) && now.Sub(st.lastAt) <= Fresh {
			u := out[st.last.PID]
			u.Current = true
			u.Title = st.last.Title
			out[st.last.PID] = u
		}
	}
	t.usage = map[uint32]*acc{}
	return out
}

// topTitles — заголовки с округлённым временем от 1 секунды, не больше MaxTitles, по убыванию времени.
func topTitles(m map[string]time.Duration) []TitleTime {
	var out []TitleTime
	for title, d := range m {
		if sec := int(d.Round(time.Second) / time.Second); sec > 0 {
			out = append(out, TitleTime{Title: title, Seconds: sec})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Seconds != out[j].Seconds {
			return out[i].Seconds > out[j].Seconds
		}
		return out[i].Title < out[j].Title
	})
	if len(out) > MaxTitles {
		out = out[:MaxTitles]
	}
	return out
}

func active(s Sample) bool {
	return s.PID != 0 && time.Duration(s.IdleMs)*time.Millisecond < IdleLimit
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}
