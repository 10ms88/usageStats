//go:build windows

package activity

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	superviseEvery = 10 * time.Second
	restartBackoff = 30 * time.Second
)

// Supervisor запускает помощника (Exe helper) в каждом активном сеансе пользователя от его имени
// и читает его вывод через анонимный канал. Ребёнок не может подменить данные: канал есть только у службы.
type Supervisor struct {
	Exe     string
	Tracker *Tracker
	Log     *log.Logger

	mu      sync.Mutex
	helpers map[uint32]*helperProc
	failed  map[uint32]time.Time
}

type helperProc struct {
	process windows.Handle
	done    chan struct{}
}

func (s *Supervisor) Run(ctx context.Context) {
	s.helpers = map[uint32]*helperProc{}
	s.failed = map[uint32]time.Time{}
	t := time.NewTicker(superviseEvery)
	defer t.Stop()
	for {
		s.reconcile()
		select {
		case <-ctx.Done():
			s.stopAll()
			return
		case <-t.C:
		}
	}
}

func (s *Supervisor) reconcile() {
	sessions, err := activeSessions()
	if err != nil {
		s.Log.Printf("помощник: список сеансов: %v", err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sid := range sessions {
		if h := s.helpers[sid]; h != nil {
			select {
			case <-h.done:
				delete(s.helpers, sid)
			default:
				continue // работает
			}
		}
		if at, ok := s.failed[sid]; ok && time.Since(at) < restartBackoff {
			continue
		}
		h, err := s.start(sid)
		if err != nil {
			s.failed[sid] = time.Now()
			s.Log.Printf("помощник в сеансе %d: %v", sid, err)
			continue
		}
		delete(s.failed, sid)
		s.helpers[sid] = h
	}
}

func (s *Supervisor) start(sid uint32) (*helperProc, error) {
	var token windows.Token
	if err := windows.WTSQueryUserToken(sid, &token); err != nil {
		return nil, fmt.Errorf("WTSQueryUserToken: %w", err)
	}
	defer token.Close()

	var r, w windows.Handle
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), InheritHandle: 1}
	if err := windows.CreatePipe(&r, &w, &sa, 0); err != nil {
		return nil, fmt.Errorf("CreatePipe: %w", err)
	}
	// читающий конец остаётся только у службы
	if err := windows.SetHandleInformation(r, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
		windows.CloseHandle(r)
		windows.CloseHandle(w)
		return nil, err
	}

	desktop, _ := windows.UTF16PtrFromString(`winsta0\default`)
	cmdline, _ := windows.UTF16PtrFromString(`"` + s.Exe + `" helper`)
	si := windows.StartupInfo{Desktop: desktop, Flags: windows.STARTF_USESTDHANDLES, StdOutput: w}
	si.Cb = uint32(unsafe.Sizeof(si))
	var pi windows.ProcessInformation
	// как os/exec: не даём другим горутинам создавать процессы, пока наследуемый дескриптор открыт
	syscall.ForkLock.Lock()
	err := windows.CreateProcessAsUser(token, nil, cmdline, nil, nil, true, windows.CREATE_NO_WINDOW, nil, nil, &si, &pi)
	syscall.ForkLock.Unlock()
	windows.CloseHandle(w)
	if err != nil {
		windows.CloseHandle(r)
		return nil, fmt.Errorf("CreateProcessAsUser: %w", err)
	}
	windows.CloseHandle(pi.Thread)

	h := &helperProc{process: pi.Process, done: make(chan struct{})}
	go s.read(sid, os.NewFile(uintptr(r), fmt.Sprintf("helper-%d", sid)), h)
	s.Log.Printf("помощник запущен в сеансе %d (pid %d)", sid, pi.ProcessId)
	return h, nil
}

func (s *Supervisor) read(sid uint32, f *os.File, h *helperProc) {
	defer close(h.done)
	defer windows.CloseHandle(h.process)
	defer f.Close()
	defer s.Tracker.Forget(sid)
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 4096), 64*1024)
	for sc.Scan() {
		var smp Sample
		if json.Unmarshal(sc.Bytes(), &smp) == nil {
			s.Tracker.Observe(sid, smp, time.Now())
		}
	}
	s.Log.Printf("помощник в сеансе %d завершился", sid)
}

func (s *Supervisor) stopAll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for sid, h := range s.helpers {
		select {
		case <-h.done:
		default:
			_ = windows.TerminateProcess(h.process, 0)
		}
		delete(s.helpers, sid)
	}
}

// activeSessions — сеансы с вошедшим пользователем, за которым сейчас сидят (WTSActive).
func activeSessions() ([]uint32, error) {
	var infos *windows.WTS_SESSION_INFO
	var count uint32
	if err := windows.WTSEnumerateSessions(0, 0, 1, &infos, &count); err != nil {
		return nil, err
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(infos)))
	var out []uint32
	for _, si := range unsafe.Slice(infos, count) {
		if si.SessionID != 0 && si.State == windows.WTSActive {
			out = append(out, si.SessionID)
		}
	}
	return out, nil
}
