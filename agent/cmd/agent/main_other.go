//go:build !windows

package main

import (
	"fmt"
	"os"
)

func main() {
	fmt.Fprintln(os.Stderr, "usagestats работает только в Windows: соберите его командой GOOS=windows GOARCH=amd64 go build ./cmd/agent")
	os.Exit(1)
}
