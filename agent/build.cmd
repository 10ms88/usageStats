@echo off
rem Сборка агента под Windows x64: bin\usagestats.exe
set GOOS=windows
set GOARCH=amd64
set CGO_ENABLED=0
go build -trimpath -ldflags "-s -w -X main.Version=0.4.0" -o bin\usagestats.exe .\cmd\agent
