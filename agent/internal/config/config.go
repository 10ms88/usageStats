// Package config хранит настройки агента и номер последнего снимка в %ProgramData%\ParentsControl.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	configFile = "config.json"
	stateFile  = "state.json"
	// DefaultInterval — как часто агент снимает список программ.
	DefaultInterval = 5 * time.Minute
)

// Config — настройки, которые пишет команда install.
type Config struct {
	ServerURL   string `json:"server_url"`
	DeviceID    string `json:"device_id"`
	Token       string `json:"token"`
	IntervalSec int    `json:"interval_sec,omitempty"`
}

// Interval — период снимков (не меньше минуты).
func (c *Config) Interval() time.Duration {
	if c.IntervalSec < 60 {
		return DefaultInterval
	}
	return time.Duration(c.IntervalSec) * time.Second
}

// Validate проверяет, что агент подключён к серверу.
func (c *Config) Validate() error {
	if c.DeviceID == "" || c.Token == "" {
		return errors.New("агент не подключён: выполните install с кодом подключения")
	}
	return ValidateServerURL(c.ServerURL)
}

// ValidateServerURL требует https (http разрешён только для localhost при разработке).
func ValidateServerURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return fmt.Errorf("некорректный адрес сервера %q", raw)
	}
	local := u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1"
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return fmt.Errorf("адрес сервера должен начинаться с https://")
	}
	return nil
}

// NormalizeServerURL убирает завершающий слэш.
func NormalizeServerURL(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

// Dir — папка данных агента: %ProgramData%\ParentsControl (или PC_AGENT_DIR для тестов и разработки).
func Dir() string {
	if d := os.Getenv("PC_AGENT_DIR"); d != "" {
		return d
	}
	if pd := os.Getenv("ProgramData"); pd != "" {
		return filepath.Join(pd, "ParentsControl")
	}
	return filepath.Join(os.TempDir(), "ParentsControl")
}

// Load читает config.json из dir.
func Load(dir string) (*Config, error) {
	var c Config
	data, err := os.ReadFile(filepath.Join(dir, configFile))
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, fmt.Errorf("config.json повреждён: %w", err)
	}
	return &c, nil
}

// Save атомарно записывает config.json.
func Save(dir string, c *Config) error {
	return writeJSON(filepath.Join(dir, configFile), c)
}

type state struct {
	Seq int64 `json:"seq"`
}

// NextSeq увеличивает и сохраняет номер снимка. Номер не повторяется даже после перезапуска.
func NextSeq(dir string) (int64, error) {
	var s state
	if data, err := os.ReadFile(filepath.Join(dir, stateFile)); err == nil {
		_ = json.Unmarshal(data, &s)
	}
	s.Seq++
	if err := writeJSON(filepath.Join(dir, stateFile), &s); err != nil {
		return 0, err
	}
	return s.Seq, nil
}

// ResetSeq обнуляет счётчик (при новом подключении устройства).
func ResetSeq(dir string) error {
	return writeJSON(filepath.Join(dir, stateFile), &state{})
}

func writeJSON(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
