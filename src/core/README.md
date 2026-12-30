# core

Планируемое общее ядро плагина и CLI. Сейчас логика ещё находится в `src/index.ts` и `src/cli.mjs`;
Telegram-уведомления вынесены в `src/ralph-telegram.mjs` (общий модуль для CLI, в плагине пока
дублируются inline). Разбиение описано в `PLAN.md`, фаза 1.

| Модуль | Ответственность |
|---|---|
| `config.ts` | Поиск, разбор и валидация `.agents/ralph.config.json`, defaults, миграции. |
| `state.ts` | `ralph.iterations.json`, версия схемы, атомарная запись. |
| `lock.ts` | Lock с PID, hostname, TTL и stale-detection. |
| `prompt.ts` | Подстановка `{milestone}`, `{branch}`, `{issue}`, `{title}`. |
| `git.ts` | Проверка ветки, dirty tree, checkout. |
| `github.ts` | Milestone, issues, существующий PR, `gh auth`. |
| `kilo.ts` | Поиск `kilo` и запуск `kilo run`. |
| `loop.ts` | State machine фаз и итераций. |
| `logger.ts` | Лог в файл и консоль, redaction, уровни. |
| `types.ts` | Общие типы `Config`, `Phase`, `State`, `Issue`. |

Правило: `core` не читает `process.cwd()` и не выбирает между плагином и CLI. Целевой каталог и
адаптеры передаются аргументами.
