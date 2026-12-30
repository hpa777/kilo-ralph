# core

Общее ядро плагина и CLI: единственный источник логики цикла. Тонкие входы — `src/index.ts`
(плагин с inline-копией Telegram) и `src/cli.ts` (CLI с `src/ralph-telegram.mjs`). Фаза 1
`PLAN.md` выполнена.

| Модуль | Ответственность |
|---|---|
| `config.ts` | Каскадный поиск `.agents/ralph.config.json` / `.claude/ralph.config.json` / `KILO_RALPH_CONFIG` / `~/.config/kilo/ralph.defaults.json`, слияние безопасных defaults, ручная валидация с предупреждениями и ошибками. |
| `state.ts` | `ralph.iterations.json`, `stateDir`, версия схемы и миграция legacy state, нормализация defaults, атомарная запись через temp + rename. |
| `lock.ts` | Lock `{ pid, hostname, startedAt }`, TTL (`lockTtlMinutes`), stale при мёртвом PID/истёкшем TTL, release только своим PID; снятие по SIGINT/SIGTERM через `registerSignals` входа. |
| `prompt.ts` | Встроенные промпты и подстановки `{milestone}`, `{branch}`, `{baseBranch}`, `{issue}`, `{title}`, `{pr}`, `{url}`, `{iteration}`, `{maxIterations}`. |
| `git.ts` | Ветка, dirty tree, checkout/create, HEAD и remote HEAD, `ensureBranch`. |
| `github.ts` | Milestone, issues, PR, feedback, закрытие issue; чистые функции вердикта. |
| `kilo.ts` | Поиск `kilo` (`KILO_BIN` → `PATH` → расширения VS Code/Insiders/VSCode Server на Windows/macOS/Linux, `.cmd`/`.bat` и пробелы в путях), запуск `kilo run`, Windows shell-quoting, таймауты, `taskkill`, защита от циклов tool-call. |
| `preflight.ts` | Проверка до старта цикла: `git --version`, `gh --version`, `gh auth status`, наличие `kilo`. |
| `loop.ts` | `currentPhase`, `runStep`, `createRuntime`, `runLoop`; оркестрация preflight, PR/review/fix/finalize и уведомлений. |
| `logger.ts` | `[ISO] message` в `<stateDir>/ralph.log` и raw-вывод дочерних процессов; консоль только через `writeLine`/`writeRaw`; лимит размера лога (по умолчанию 5 МБ) и redaction секретов из env/шаблонов. |
| `types.ts` | Общие типы `Config`, `Phase`, `State`, `Issue`, сервисы и `Notifier`. |

Правило: `core` не читает `process.cwd()`/`process.env` и не выбирает между плагином и CLI.
Каталог, `env`, PID, платформа, `homeDir`, часы, логгер и адаптеры передаются явно; режим state
задаётся опцией `runLoop({ resetProgress })`. Фаза 2 `PLAN.md` выполнена.

Фаза 4 `PLAN.md` выполнена: lock с hostname/TTL и снятием по сигналам, `maxIterations` после успешного
`kilo run`, `closeMode`, CLI-флаги `--once`/`--phase`/`--reset`/`--json`, лимит и redaction лога,
таймауты `gh`/`kilo run`, запрет старта на грязном рабочем дереве. Отложено на следующие фазы:
уровни логгера (`logLevel`), интеграционные тесты с фейковыми бинарями.
