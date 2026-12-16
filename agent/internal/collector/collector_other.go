//go:build !windows

package collector

import "errors"

// Collector на других ОС не работает: агент рассчитан только на Windows.
type Collector struct{}

func New() *Collector { return &Collector{} }

func (c *Collector) Collect() (*Result, error) {
	return nil, errors.New("сбор процессов поддерживается только в Windows")
}
