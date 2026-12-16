@echo off
rem Сборка агента под Windows x64: bin\pc-agent.exe
set GOOS=windows
set GOARCH=amd64
set CGO_ENABLED=0
go build -trimpath -ldflags "-s -w -X main.Version=0.1.0" -o bin\pc-agent.exe .\cmd\agent
