// Package collector снимает список процессов в пользовательских сессиях Windows.
// Формат полей совпадает с docs/protocol.md.
package collector

// Session — сеанс входа пользователя Windows.
type Session struct {
	SessionID uint32 `json:"session_id"`
	User      string `json:"user,omitempty"`
	State     string `json:"state"`
	Locked    bool   `json:"locked"`
}

// Process — запущенный процесс в пользовательском сеансе.
type Process struct {
	PID       uint32 `json:"pid"`
	Name      string `json:"name"`
	Path      string `json:"path,omitempty"`
	SessionID uint32 `json:"session_id"`
	StartedAt string `json:"started_at,omitempty"`
	Product   string `json:"product,omitempty"`
	// Заполняются по данным помощника в сеансе пользователя (пакет activity).
	Foreground        bool   `json:"foreground,omitempty"`         // окно активно в момент снимка
	ForegroundSeconds int    `json:"foreground_seconds,omitempty"` // секунд на переднем плане с прошлого снимка
	WindowTitle       string `json:"window_title,omitempty"`
	// Titles — активное время по заголовкам окна (вкладки браузера) с прошлого снимка (агент 0.5.0).
	Titles []TitleTime `json:"titles,omitempty"`
}

// TitleTime — сколько секунд было активным окно с этим заголовком.
type TitleTime struct {
	Title   string `json:"title"`
	Seconds int    `json:"seconds"`
}

// Result — то, что собрано за один снимок.
type Result struct {
	Sessions  []Session
	Processes []Process
}

// MaxProcesses — сервер не принимает снимки больше этого.
const MaxProcesses = 5000
