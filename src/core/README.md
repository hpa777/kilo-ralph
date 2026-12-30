# core

Общее ядро плагина и CLI: единственный источник логики цикла. Тонкие входы — `src/index.ts`
(плагин с inline-копией Telegram) и `src/cli.ts` (CLI с `src/ralph-telegram.mjs`). Фаза 1
`PLAN.md` выполнена.

| Модуль | Ответственность |
|---|---|
| `config.ts` | Поиск и разбор `.agents/ralph.config.json` / `.claude/ralph.config.json` / `KILO_RALPH_CONFIG`. Валидация и миграции — позже. |
| `state.ts` | `ralph.iterations.json`, нормализация defaults, атомарная запись через temp + rename. Версии схемы пока нет. |
| `lock.ts` | Lock `{ pid, startedAt }`, stale при мёртвом PID, release только своим PID. Без hostname/TTL. |
| `prompt.ts` | Встроенные промпты и подстановки `{milestone}`, `{branch}`, `{issue}`, `{title}`, `{pr}`, `{url}`, `{iteration}`, `{maxIterations}`. |
| `git.ts` | Ветка, dirty tree, checkout/create, HEAD и remote HEAD, `ensureBranch`. |
| `github.ts` | Milestone, issues, PR, feedback, закрытие issue; чистые функции вердикта. Без `gh auth` preflight. |
| `kilo.ts` | Поиск `kilo` (`KILO_BIN` → `PATH` → расширения VS Code/Insiders), запуск `kilo run`, Windows shell-quoting, таймауты, `taskkill`, защита от циклов tool-call. |
| `loop.ts` | `currentPhase`, `runStep`, `createRuntime`, `runLoop`; оркестрация PR/review/fix/finalize и уведомлений. |
| `logger.ts` | `[ISO] message` в `.agents/ralph.log` и raw-вывод дочерних процессов; консоль только через `writeLine`/`writeRaw`. Без уровней и redaction. |
| `types.ts` | Общие типы `Config`, `Phase`, `State`, `Issue`, сервисы и `Notifier`. |

Правило: `core` не читает `process.cwd()`/`process.env` и не выбирает между плагином и CLI.
Каталог, `env`, PID, платформа, `homeDir`, часы, логгер и адаптеры передаются явно; режим state
задаётся опцией `runLoop({ resetProgress })`.

Отложено на следующие фазы `PLAN.md`: валидация и миграции конфига, `stateDir`, `configVersion`,
`baseBranch`, `lockTtlMinutes`/hostname/TTL lock, `gh auth` preflight, уровни логгера и redaction,
`init`/`doctor`, интеграционные тесты с фейковыми бинарями.
