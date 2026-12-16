//go:build windows

package collector

import (
	"fmt"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	wtsapi32                        = windows.NewLazySystemDLL("wtsapi32.dll")
	procWTSQuerySessionInformationW = wtsapi32.NewProc("WTSQuerySessionInformationW")
)

const (
	wtsUserName      = 5
	wtsDomainName    = 7
	wtsSessionInfoEx = 25

	wtsSessionStateLock = 0

	maxProductCache = 4096
)

// Collector хранит кэш названий программ (чтение ресурсов версии exe — не бесплатное).
type Collector struct {
	mu       sync.Mutex
	products map[string]string
}

func New() *Collector { return &Collector{products: map[string]string{}} }

// Collect возвращает пользовательские сеансы и процессы в них. Сеанс 0 (службы) пропускается.
func (c *Collector) Collect() (*Result, error) {
	sessions, err := listSessions()
	if err != nil {
		return nil, fmt.Errorf("WTSEnumerateSessions: %w", err)
	}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, fmt.Errorf("CreateToolhelp32Snapshot: %w", err)
	}
	defer windows.CloseHandle(snap)

	var res Result
	res.Sessions = sessions
	var pe windows.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	for err = windows.Process32First(snap, &pe); err == nil; err = windows.Process32Next(snap, &pe) {
		pid := pe.ProcessID
		if pid == 0 || pid == 4 {
			continue
		}
		var sid uint32
		if windows.ProcessIdToSessionId(pid, &sid) != nil || sid == 0 {
			continue
		}
		p := Process{PID: pid, Name: windows.UTF16ToString(pe.ExeFile[:]), SessionID: sid}
		if h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid); err == nil {
			p.Path = imagePath(h)
			var created, exited, kernel, user windows.Filetime
			if windows.GetProcessTimes(h, &created, &exited, &kernel, &user) == nil && created.Nanoseconds() > 0 {
				p.StartedAt = time.Unix(0, created.Nanoseconds()).Format(time.RFC3339)
			}
			windows.CloseHandle(h)
		}
		if p.Path != "" {
			p.Product = c.product(p.Path)
		}
		res.Processes = append(res.Processes, p)
		if len(res.Processes) >= MaxProcesses {
			break
		}
	}
	return &res, nil
}

func imagePath(h windows.Handle) string {
	buf := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buf))
	if windows.QueryFullProcessImageName(h, 0, &buf[0], &size) != nil {
		return ""
	}
	return windows.UTF16ToString(buf[:size])
}

// product — понятное название программы из ресурсов версии exe: FileDescription, иначе ProductName.
func (c *Collector) product(path string) string {
	key := strings.ToLower(path)
	c.mu.Lock()
	if v, ok := c.products[key]; ok {
		c.mu.Unlock()
		return v
	}
	c.mu.Unlock()
	v := readProduct(path)
	c.mu.Lock()
	if len(c.products) >= maxProductCache {
		c.products = map[string]string{}
	}
	c.products[key] = v
	c.mu.Unlock()
	return v
}

func readProduct(path string) string {
	size, err := windows.GetFileVersionInfoSize(path, nil)
	if err != nil || size == 0 {
		return ""
	}
	data := make([]byte, size)
	if windows.GetFileVersionInfo(path, 0, size, unsafe.Pointer(&data[0])) != nil {
		return ""
	}
	block := unsafe.Pointer(&data[0])
	langs := []string{"040904b0", "040904e4", "041904b0", "041904e3"}
	var tr unsafe.Pointer
	var trLen uint32
	if windows.VerQueryValue(block, `\VarFileInfo\Translation`, unsafe.Pointer(&tr), &trLen) == nil && trLen >= 4 {
		lang := *(*uint16)(tr)
		cp := *(*uint16)(unsafe.Add(tr, 2))
		langs = append([]string{fmt.Sprintf("%04x%04x", lang, cp)}, langs...)
	}
	for _, key := range []string{"FileDescription", "ProductName"} {
		for _, l := range langs {
			var ptr unsafe.Pointer
			var n uint32
			if windows.VerQueryValue(block, `\StringFileInfo\`+l+`\`+key, unsafe.Pointer(&ptr), &n) != nil || n == 0 {
				continue
			}
			if s := strings.TrimSpace(windows.UTF16PtrToString((*uint16)(ptr))); s != "" {
				if len(s) > 256 {
					s = s[:256]
				}
				return s
			}
		}
	}
	return ""
}

var stateNames = map[uint32]string{
	windows.WTSActive:       "active",
	windows.WTSConnected:    "connected",
	windows.WTSDisconnected: "disconnected",
}

func listSessions() ([]Session, error) {
	var infos *windows.WTS_SESSION_INFO
	var count uint32
	if err := windows.WTSEnumerateSessions(0, 0, 1, &infos, &count); err != nil {
		return nil, err
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(infos)))
	var out []Session
	for _, s := range unsafe.Slice(infos, count) {
		state, ok := stateNames[s.State]
		if s.SessionID == 0 || !ok {
			continue
		}
		user := querySessionString(s.SessionID, wtsUserName)
		if user == "" {
			continue // экран входа без пользователя
		}
		if domain := querySessionString(s.SessionID, wtsDomainName); domain != "" {
			user = domain + `\` + user
		}
		out = append(out, Session{SessionID: s.SessionID, User: user, State: state, Locked: sessionLocked(s.SessionID)})
	}
	return out, nil
}

func querySession(sid uint32, class int) (unsafe.Pointer, uint32, bool) {
	var buf unsafe.Pointer
	var n uint32
	r, _, _ := procWTSQuerySessionInformationW.Call(0, uintptr(sid), uintptr(class), uintptr(unsafe.Pointer(&buf)), uintptr(unsafe.Pointer(&n)))
	if r == 0 || buf == nil {
		return nil, 0, false
	}
	return buf, n, true
}

func querySessionString(sid uint32, class int) string {
	buf, _, ok := querySession(sid, class)
	if !ok {
		return ""
	}
	defer windows.WTSFreeMemory(uintptr(buf))
	return windows.UTF16PtrToString((*uint16)(buf))
}

// sessionLocked читает WTSINFOEXW: Level (4 байта), затем WTSINFOEX_LEVEL1_W
// { SessionId, SessionState, SessionFlags, ... }. SessionFlags = 0 — экран заблокирован (Windows 8+).
func sessionLocked(sid uint32) bool {
	buf, n, ok := querySession(sid, wtsSessionInfoEx)
	if !ok {
		return false
	}
	defer windows.WTSFreeMemory(uintptr(buf))
	if n < 16 || *(*uint32)(buf) != 1 {
		return false
	}
	return *(*int32)(unsafe.Add(buf, 12)) == wtsSessionStateLock
}
