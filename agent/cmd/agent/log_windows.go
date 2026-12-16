//go:build windows

package main

import (
	"context"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
)

const (
	logName    = "agent.log"
	maxLogSize = 1 << 20 // 1 МБ, затем agent.log → agent.log.1
)

// rotatingLog — простой журнал в папке данных с ротацией по размеру.
type rotatingLog struct {
	mu         sync.Mutex
	path       string
	f          *os.File
	size       int64
	alsoStdout bool
	logger     *log.Logger
}

func openLog(dir string) *rotatingLog {
	_ = os.MkdirAll(dir, 0o700)
	l := &rotatingLog{path: filepath.Join(dir, logName)}
	l.open()
	l.logger = log.New(l, "", log.LstdFlags)
	return l
}

func (l *rotatingLog) open() {
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	l.f = f
	if st, err := f.Stat(); err == nil {
		l.size = st.Size()
	}
}

func (l *rotatingLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.alsoStdout {
		_, _ = os.Stdout.Write(p)
	}
	if l.f == nil {
		return len(p), nil
	}
	if l.size+int64(len(p)) > maxLogSize {
		l.f.Close()
		_ = os.Rename(l.path, l.path+".1")
		l.f, l.size = nil, 0
		l.open()
		if l.f == nil {
			return len(p), nil
		}
	}
	n, err := l.f.Write(p)
	l.size += int64(n)
	return n, err
}

func (l *rotatingLog) Logger() *log.Logger { return l.logger }

func (l *rotatingLog) Close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f != nil {
		l.f.Close()
		l.f = nil
	}
}

var _ io.Writer = (*rotatingLog)(nil)

func signalContext() (context.Context, context.CancelFunc) {
	return signal.NotifyContext(context.Background(), os.Interrupt)
}
