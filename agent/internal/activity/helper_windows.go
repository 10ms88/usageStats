//go:build windows

package activity

import (
	"encoding/json"
	"io"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32               = windows.NewLazySystemDLL("user32.dll")
	procGetWindowTextW   = user32.NewProc("GetWindowTextW")
	procGetLastInputInfo = user32.NewProc("GetLastInputInfo")
	procEnumChildWindows = user32.NewProc("EnumChildWindows")
	kernel32             = windows.NewLazySystemDLL("kernel32.dll")
	procGetTickCount     = kernel32.NewProc("GetTickCount")
)

// HelperInterval — как часто помощник сообщает активное окно.
const HelperInterval = 2 * time.Second

// RunHelper работает в сеансе пользователя: пишет в w по строке JSON (Sample) каждые HelperInterval.
// Завершается, когда запись не удаётся (служба остановилась и закрыла канал).
func RunHelper(w io.Writer) error {
	enc := json.NewEncoder(w)
	for {
		if err := enc.Encode(currentSample()); err != nil {
			return err
		}
		time.Sleep(HelperInterval)
	}
}

func currentSample() Sample {
	var s Sample
	s.IdleMs = idleMs()
	hwnd := windows.GetForegroundWindow()
	if hwnd == 0 {
		return s
	}
	var pid uint32
	if _, err := windows.GetWindowThreadProcessId(hwnd, &pid); err != nil {
		return s
	}
	s.PID = pid
	s.Title = windowText(hwnd)
	// Приложения из Microsoft Store рисуются в окне ApplicationFrameHost — ищем настоящий процесс среди дочерних окон
	if strings.EqualFold(processName(pid), "applicationframehost.exe") {
		if child := childProcess(hwnd, pid); child != 0 {
			s.PID = child
		}
	}
	return s
}

func windowText(hwnd windows.HWND) string {
	buf := make([]uint16, 1024)
	n, _, _ := procGetWindowTextW.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return windows.UTF16ToString(buf[:n])
}

type lastInputInfo struct {
	cbSize uint32
	dwTime uint32
}

func idleMs() uint32 {
	lii := lastInputInfo{cbSize: uint32(unsafe.Sizeof(lastInputInfo{}))}
	if r, _, _ := procGetLastInputInfo.Call(uintptr(unsafe.Pointer(&lii))); r == 0 {
		return 0
	}
	now, _, _ := procGetTickCount.Call()
	return uint32(now) - lii.dwTime // переполнение GetTickCount раз в 49 дней обрабатывается беззнаковым вычитанием
}

func processName(pid uint32) string {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	buf := make([]uint16, windows.MAX_PATH)
	size := uint32(len(buf))
	if windows.QueryFullProcessImageName(h, 0, &buf[0], &size) != nil {
		return ""
	}
	return filepath.Base(windows.UTF16ToString(buf[:size]))
}

func childProcess(hwnd windows.HWND, framePID uint32) uint32 {
	var found uint32
	cb := windows.NewCallback(func(child windows.HWND, _ uintptr) uintptr {
		var pid uint32
		if _, err := windows.GetWindowThreadProcessId(child, &pid); err == nil && pid != framePID {
			found = pid
			return 0 // нашли — останавливаем перебор
		}
		return 1
	})
	procEnumChildWindows.Call(uintptr(hwnd), cb, 0)
	return found
}
