// Package sender — HTTPS-клиент агента: регистрация по коду и отправка снимков.
package sender

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

var (
	// ErrRejected — сервер счёл снимок некорректным (400/413/422): повторять бессмысленно.
	ErrRejected = errors.New("сервер отклонил снимок")
	// ErrUnauthorized — токен не принят (устройство удалено на странице родителя).
	ErrUnauthorized = errors.New("сервер не принял токен устройства")
)

type Client struct {
	BaseURL   string
	Token     string
	UserAgent string
	HTTP      *http.Client
	// Update — новая версия агента из последнего принятого снимка (nil — обновляться не нужно).
	Update *UpdateInfo
}

// UpdateInfo — сервер предлагает обновиться до этой сборки.
type UpdateInfo struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
	Size    int64  `json:"size"`
}

type snapshotReply struct {
	Update *UpdateInfo `json:"update"`
}

func New(baseURL, token, version string) *Client {
	return &Client{BaseURL: baseURL, Token: token, UserAgent: "UsageStats/" + version, HTTP: &http.Client{Timeout: 30 * time.Second}}
}

type apiError struct {
	Error string `json:"error"`
}

func readError(resp *http.Response) string {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	var e apiError
	if json.Unmarshal(body, &e) == nil && e.Error != "" {
		return e.Error
	}
	return resp.Status
}

// Send отправляет один снимок. nil — принят (в том числе как дубль).
func (c *Client) Send(ctx context.Context, body []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/api/v1/snapshots", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("User-Agent", c.UserAgent)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		var reply snapshotReply
		if json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&reply) == nil {
			c.Update = reply.Update
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil
	case resp.StatusCode == http.StatusUnauthorized:
		return fmt.Errorf("%w: %s", ErrUnauthorized, readError(resp))
	case resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusRequestEntityTooLarge || resp.StatusCode == http.StatusUnprocessableEntity:
		return fmt.Errorf("%w: %s", ErrRejected, readError(resp))
	default:
		return fmt.Errorf("сервер ответил %d: %s", resp.StatusCode, readError(resp))
	}
}

// Registration — ответ на регистрацию устройства.
type Registration struct {
	DeviceID string `json:"device_id"`
	Token    string `json:"token"`
	Name     string `json:"name"`
}

// Register обменивает одноразовый код на постоянный токен устройства.
func Register(ctx context.Context, baseURL, code, version string) (*Registration, error) {
	c := New(baseURL, "", version)
	body, _ := json.Marshal(map[string]string{"code": code})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/devices/register", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", c.UserAgent)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("регистрация не удалась: %s", readError(resp))
	}
	var r Registration
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&r); err != nil {
		return nil, fmt.Errorf("некорректный ответ сервера: %w", err)
	}
	if r.DeviceID == "" || r.Token == "" {
		return nil, errors.New("сервер не вернул токен устройства")
	}
	return &r, nil
}

// Goodbye сообщает серверу, почему агент замолкает: shutdown, sleep, stop, uninstall, update.
func (c *Client) Goodbye(ctx context.Context, reason string) error {
	body, _ := json.Marshal(map[string]string{"reason": reason})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/api/v1/goodbye", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("User-Agent", c.UserAgent)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("сервер ответил %d: %s", resp.StatusCode, readError(resp))
	}
	return nil
}

// Chunk скачивает кусок сборки агента начиная с offset.
func (c *Client) Chunk(ctx context.Context, version string, offset int64) ([]byte, error) {
	u := fmt.Sprintf("%s/api/v1/agent/download?version=%s&offset=%d", c.BaseURL, url.QueryEscape(version), offset)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("User-Agent", c.UserAgent)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("скачивание: %s", readError(resp))
	}
	return io.ReadAll(io.LimitReader(resp.Body, 8<<20))
}
