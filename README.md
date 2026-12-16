# ParentsControl (usageStats)

Родительский контроль для Windows: агент раз в 5 минут отправляет список запущенных программ,
сервер в Yandex Cloud считает время по программам и показывает родителю отчёт за день, правила и тревоги.

Архитектура: [ParentsControl: архитектура и формат данных](https://claude.ai/artifact/WdGoPLTdMwp3gbamQkRcoC).
Формат данных: [docs/protocol.md](docs/protocol.md).

```
agent/    Go: служба Windows (сбор процессов, буфер на диске, отправка по HTTPS)
server/   Node.js 22: Yandex Cloud Functions + API Gateway + serverless YDB, стек как в проекте costs
docs/     протокол агент → сервер
```

Бот MAX пока не подключён: отчёт и тревоги видны на веб-странице, текст отчёта уже готов для отправки ботом
(`server/src/core/report.js`, функция `reportText`).

## Сервер

```
cd server
npm install
npm test                 # тесты на хранилище в памяти
npm start                # http://localhost:8788, пароль из .env.local (см. .env.example)
```

| Файл | Назначение |
|---|---|
| `src/core/api.js` | Роутинг и проверка запросов: `/api/v1/*` для агента, `/api/*` для страницы |
| `src/core/ingest.js` | Приём снимка, дедупликация по `seq`, сессии программ, запись тревог |
| `src/core/report.js` | Отчёт за местный день, правила, текст отчёта |
| `src/core/devices.js` | Код подключения → токен устройства (хранятся только SHA-256) |
| `src/core/auth.js` | Вход родителя по паролю, подписанная HttpOnly-cookie (из costs) |
| `src/core/categories.js` | Категории программ по умолчанию (игры, браузеры, системные …) |
| `src/store/ydb.js` | Хранилище в YDB, схема `SCHEMA` |
| `src/store/memory.js` | Хранилище в памяти, эталон контракта |
| `src/yandex/handler.js` | Точка входа функции: HTTP и ночной таймер |
| `public/` | Страница родителя: отчёт, правила, программы, компьютеры |

### Таблицы YDB

`devices`, `pair_codes`, `snapshots` (лёгкая часть: seq и время), `snapshot_payloads` (сырой JSON, 30 дней),
`apps` (справочник и категории), `app_sessions` (сессии программ), `rules`, `alerts_sent`.
Частые выборки идут по вторичным индексам, чтобы не читать всю историю.

### Деплой в Yandex Cloud

Нужен `yc` CLI (`yc init`) и файл `server/.env.production` (`PARENT_PASSWORD`, `SESSION_SECRET`, необязательно `REPORT_TZ`).

```
cd server
npm run deploy:yandex
```

Скрипт идемпотентный, как в costs: сервисный аккаунт `parents-control-sa`, serverless YDB `parents-control`,
бакет резервных копий, функция `parents-control`, таймер `parents-control-nightly` (копия данных и очистка
снимков старше 30 дней в 03:00 МСК) и API Gateway. В конце печатает адрес сервера.

Восстановление из копии: `npm run restore -- backups/ГГГГ-ММ-ДД.json [--local]`.

## Агент

Сборка (нужен Go 1.23+), на Windows: `agent\build.cmd`, на Linux/macOS:

```
cd agent
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o bin/pc-agent.exe ./cmd/agent
go test ./...
```

Установка на компьютере ребёнка (командная строка от имени администратора):

1. На странице родителя: «Компьютеры» → «Подключить компьютер» → код.
2. `pc-agent.exe install -server https://<адрес API Gateway> -code ABCD-2345`

Агент копирует себя в `C:\Program Files\ParentsControl\`, ставит службу `ParentsControlAgent`
(автозапуск, от имени SYSTEM, перезапуск при сбое) и хранит настройки, токен, буфер и журнал
в `C:\ProgramData\ParentsControl\` с доступом только для SYSTEM и администраторов.
Ребёнок без прав администратора не может остановить службу или прочитать токен.

С версии 0.2.0 служба запускает в сеансе пользователя помощника (`pc-agent.exe helper`): он видит активное окно,
его заголовок и время без ввода. По этим данным отчёт показывает реальное время работы с программами, а лимиты
считаются по нему. Помощника запускает и перезапускает служба, отдельной установки он не требует.

Обновление агента: собрать новую версию и выполнить `pc-agent.exe install` от администратора без `-code`:
сохранённое подключение останется, служба перезапустится с новым exe.

Другие команды: `pc-agent.exe status`, `pc-agent.exe once` (показать снимок без отправки),
`pc-agent.exe uninstall [-purge]`.

## Что дальше

- Бот MAX: вечерний отчёт и тревоги (`report.js` уже готовит текст).
- Установщик MSI (WiX) вместо команды `install`.
