# План разработки и развёртывания kilo-ralph

## 1. Цель

Сделать самостоятельный npm-пакет `kilo-ralph`, который:

- устанавливается как плагин Kilo глобально или в конкретный проект;
- запускает автономный цикл по GitHub issues;
- работает как CLI без запущенного Kilo;
- не требует копирования исходников между проектами;
- версионируется, тестируется и публикуется через CI.

Проект `iico-integration` после стабилизации пакета становится обычным потребителем: у него остаются
только `.agents/ralph.config.json` и `.agents/ralph.md`.

## 2. Текущее состояние

Версия `0.2.0` синхронизирована с рабочим циклом `iico-integration` (автоисправление замечаний code
review, финальный merge-промпт, Telegram-уведомления, запасная модель ревью, проверка публикации
отзыва и защита от циклов tool-call). В каталоге `kilo-ralph/`:

- `src/index.ts` — плагин Kilo (`export default { id: "ralph", server }`);
- `src/cli.mjs` — CLI для запуска без Kilo (поддерживает `--dir` и `--dry-run`);
- `src/ralph-telegram.mjs` — общее ядро Telegram-уведомлений для CLI;
- `templates/ralph.md` — правила работы агента в цикле (включая UTF-8/PowerShell);
- `templates/ralph.config.example.json` — пример конфига со всеми ключами;
- `skills/prd`, `skills/plan`, `skills/issues` и `commands/research.md` — скилы и команда для
  переноса в другие проекты;
- `package.json`, `tsconfig.json`, `tsup.config.ts`, `.gitignore`;
- `.github/workflows/ci.yml`, `.github/workflows/release.yml`;
- `test/templates.test.mjs` — smoke-тесты шаблонов, скилов и package.json;
- `test/telegram.spec.ts` — тесты Telegram-уведомлений и паритета с плагином;
- `README.md` — установка, конфиг, CLI, скилы, безопасность.

Известные ограничения текущей версии:

1. Плагин и CLI дублируют логику цикла, конфига, state, git и GitHub (включая отдельную реализацию
   Telegram-уведомлений в плагине).
2. Конфиг и state жёстко привязаны к `.agents/`.
3. Поиск `kilo` учитывает только `~/.vscode/extensions` и `~/.vscode-insiders/extensions`; нет
   `.vscode-server/extensions` и других платформенных путей.
4. Нет команды `init`, шаблоны, скилы и команда копируются вручную.
5. Нет валидации конфига: опечатки и неверные типы проявляются только в середине цикла.
6. Lock не имеет TTL и не защищает от переиспользования PID.
7. Поведение state у плагина и CLI различается: плагин продолжает с сохранённой фазы, CLI сбрасывает
   state при каждом запуске.
8. `maxIterations` увеличивается до запуска `kilo run`; неудачный запуск расходует итерацию.
9. `closeIssues: true` закрывает issue сразу после `exit 0`, даже если реализация неполная.
10. `autoApprove` по умолчанию `true` — опасно для нового пользователя.
11. Нет интеграционных тестов цикла с фейковыми `gh`/`kilo`.

## 3. Целевая архитектура

```
src/
  index.ts              # тонкий вход плагина
  cli.ts                # тонкий вход CLI
  init.ts               # kilo-ralph init
  doctor.ts             # kilo-ralph doctor
  core/
    config.ts           # поиск, разбор, валидация, defaults
    state.ts            # iterations.json, версия схемы, миграции
    lock.ts             # lock с PID, host, TTL, stale-detection
    prompt.ts           # подстановка {milestone}, {branch}, {issue}, {title}
    git.ts              # ветки, dirty tree, checkout
    github.ts           # milestone, issues, PR, gh auth
    kilo.ts             # поиск бинаря, запуск kilo run
    loop.ts             # phase/iteration state machine
    logger.ts           # лог, redaction, уровни
    types.ts            # Config, Phase, State, Issue
templates/
  ralph.md
  ralph.config.example.json
test/
  unit/...
  integration/...
```

Правила:

- `core` не знает, откуда его вызвали: плагин или CLI.
- Плагин и CLI только собирают зависимости и вызывают `runLoop`.
- Все внешние команды (`git`, `gh`, `kilo`) проходят через инъектируемые адаптеры — это нужно для
  тестов.
- Логирование и state не зависят от `process.cwd()`; целевой каталог передаётся явно.

### Модель конфига

Приоритет поиска:

1. `KILO_RALPH_CONFIG`;
2. `<project>/.agents/ralph.config.json`;
3. `<project>/.claude/ralph.config.json` (legacy);
4. `~/.config/kilo/ralph.defaults.json` — только неопасные defaults, **без** `active`, `prompt`,
   `milestone`, `branch`.

Новые ключи:

| Ключ | Назначение |
|---|---|
| `stateDir` | Каталог состояния, по умолчанию `.agents`. |
| `configVersion` | Версия схемы конфига. |
| `closeIssues` | Оставить, но добавить `closeMode: "after-run" \| "after-merge"`. |
| `baseBranch` | Базовая ветка для PR, по умолчанию `main`. |
| `lockTtlMinutes` | TTL lock, по умолчанию 24 часа. |
| `logLevel` | `debug`, `info`, `warn`, `error`. |
| `dryRun` | Не запускать `kilo run`, только показать план. |

При старте конфиг валидируется: неизвестные ключи предупреждают, неверные типы останавливают цикл с
понятной ошибкой.

## 4. Фазы разработки

### Фаза 0. Bootstrap — сделано

- [x] Создать структуру standalone-репозитория.
- [x] Перенести плагин, CLI, шаблоны и README.
- [x] Добавить `package.json`, `tsconfig.json`, `tsup.config.ts`.
- [x] Добавить CI и release workflow.
- [x] Добавить smoke-тесты шаблонов.
- [x] Проверить `npm run ci` локально: typecheck, тесты, сборка.
- [x] Проверить доступность имени `kilo-ralph` в npm — свободно.
- [x] Создать отдельный GitHub-репозиторий и сделать первый push.
- [x] Выбрать лицензию и добавить `LICENSE`.

Оценка: 0.5 дня.

### Фаза 1. Общее ядро — сделано

- [x] Вынести `runLoop`, `runStep`, `readConfig`, `readState`, `ensureBranch`, `resolveMilestone`,
      `listIssues`, `closeIssue`, `runKilo` в `src/core/*`.
- [x] Сделать `src/index.ts` тонким входом плагина.
- [x] Переписать CLI на TypeScript (`src/cli.ts`) поверх `core/loop`.
- [x] Убрать дублирование и расхождения поведения плагина/CLI.
- [x] Добавить инъекцию зависимостей для `execFile`, `spawn`, `Date`, логгера.
- [x] Сохранить обратную совместимость конфига и state.

Критерий готовности: плагин и CLI используют один и тот же код цикла; тесты покрывают `runStep` без
реальных `gh` и `kilo`.

Оценка: 1–2 дня.

### Фаза 2. Переносимость и конфиг — сделано

- [x] Добавить `stateDir` с дефолтом `.agents`.
- [x] Добавить `baseBranch` в конфиг и PR-промпт.
- [x] Добавить `configVersion` и миграцию state.
- [x] Реализовать каскадный поиск конфига и глобальные defaults.
- [x] Добавить Zod-схему или ручную валидацию с человекочитаемыми ошибками.
- [x] Расширить поиск `kilo`:
      `KILO_BIN` → `PATH` → VS Code / Insiders / VSCode Server extensions на Windows, macOS, Linux.
- [x] Проверять `git`, `gh`, `kilo`, `gh auth status` до начала цикла.
- [x] Учесть пути с пробелами и `.cmd`/`.bat` на Windows.

Критерий готовности: пакет запускается в чистом проекте на Windows и Linux без правок исходников.

Оценка: 1 день.

### Фаза 3. `init` и `doctor` — сделано

- [x] `kilo-ralph init` создаёт:
      `.agents/ralph.config.json` с `"active": false`,
      `.agents/ralph.md`,
      записи в `.gitignore`,
      при необходимости подсказку про `tsconfig.exclude`.
- [x] Флаги: `--force`, `--dir`, `--template`, `--no-gitignore`.
- [x] `kilo-ralph doctor` проверяет Node, git, gh, авторизацию, kilo, конфиг, milestone, issues.
- [x] `kilo-ralph doctor --json` для CI и отладки.
- [x] Не перезаписывать существующие файлы без `--force`.

Критерий готовности: новый проект настраивается одной командой, `doctor` объясняет каждую проблему.

Оценка: 1 день.

### Фаза 4. Надёжность и безопасность — сделано

- [x] Lock: PID + hostname + `startedAt`, TTL, корректное снятие при SIGINT/SIGTERM.
- [x] `maxIterations` увеличивать только после успешного `kilo run`.
- [x] Добавить `--once`, `--phase N`, `--reset`, `--json`, `--help`, `--version`.
- [x] Проверять существующий PR перед созданием нового.
- [x] Добавить `closeMode`: после запуска или после мержа.
- [x] Сделать `autoApprove: false` дефолтом в шаблоне; явно предупреждать при `true`.
- [x] Ограничить размер лога и добавить redaction секретов.
- [x] Таймауты для `gh` и `kilo run`; понятные коды выхода.
- [x] Не запускать цикл при грязном рабочем дереве, если `switchBranch: true`.

Критерий готовности: повторный запуск не создаёт дубли PR/issues; прерванный цикл не оставляет
вечный lock; ошибки не раскрывают секреты.

Оценка: 1–2 дня.

### Фаза 5. Тесты

- [ ] Unit: config, prompt, state, lock, milestone, выбор следующей issue.
- [ ] Integration: временный git-репозиторий + фейковые `gh` и `kilo` в `PATH`.
- [ ] Сценарии: успешная итерация, `kilo run` с ошибкой, пустой milestone, лимит итераций,
      грязное дерево, stale lock, существующий PR.
- [ ] E2E вручную: один реальный проект, `--dry-run`, затем одна issue.
- [ ] CI: Node 20 и 22, Ubuntu и Windows.
- [ ] Покрытие ключевого ядра не ниже 80%.

Критерий готовности: `npm run ci` зелёный на матрице ОС; регрессии ловятся без реального GitHub.

Оценка: 1–2 дня.

### Фаза 6. Документация и упаковка

- [ ] Обновить README под финальный API (`init`, `doctor`, флаги CLI).
- [ ] Добавить `CHANGELOG.md` и правила версионирования (SemVer).
- [ ] Добавить `LICENSE`.
- [ ] Проверить `npm pack` и содержимое tarball.
- [ ] Добавить `repository`, `homepage`, `bugs` в `package.json`.
- [ ] Описать матрицу совместимости с версиями Kilo.
- [ ] Добавить примеры для GitHub Actions.

Критерий готовности: `npm pack --dry-run` содержит только нужные файлы; README позволяет
установить пакет без чтения исходников.

Оценка: 1 день.

### Фаза 7. Пилот

- [ ] Создать GitHub-репозиторий `kilo-ralph`, защитить `main`, включить CI.
- [ ] Опубликовать `0.1.0` (или `0.0.1` для теста) в npm.
- [ ] Установить пакет в один пилотный проект через `file://` или npm.
- [ ] Прогнать `doctor`, `--dry-run`, одну реальную issue.
- [ ] Проверить снятие lock, закрытие issue, создание PR, review.
- [ ] Собрать замечания и выпустить patch.

Критерий готовности: пилотный проект прошёл полный цикл фазы без ручных правок пакета.

Оценка: 1 день.

### Фаза 8. Раскатка и миграция iico-integration

- [ ] Подключить пакет в `iico-integration` глобально или через `.kilo/kilo.json`.
- [ ] Удалить локальные `.kilo/plugin/ralph.ts` и `scripts/ralph.mjs`.
- [ ] Удалить `ralph` из `package.json`, если используется `npx kilo-ralph`.
- [ ] Убрать исключение `.kilo` из `tsconfig*.json`, если локального плагина больше нет.
- [ ] Оставить `.agents/ralph.config.json` и `.agents/ralph.md`.
- [ ] Обновить `.agents/README.md` ссылкой на пакет.
- [ ] Раскатать на остальные проекты.
- [ ] Настроить обновление версий и просмотр changelog.

Критерий готовности: в проектах нет копий кода плагина; обновление — это изменение версии пакета.

Оценка: 0.5–1 день.

## 5. Развёртывание

### 5.1. Публикация в npm

1. Проверить имя:

   ```bash
   npm view kilo-ralph version
   ```

   Если имя занято — использовать scope, например `@hpa777/kilo-ralph`, и обновить README/примеры.

2. Создать токен npm с правом публикации, добавить в GitHub Secrets как `NPM_TOKEN`.

3. Собрать и проверить локально:

   ```bash
   npm ci
   npm run ci
   npm pack --dry-run
   ```

4. Опубликовать:

   ```bash
   npm version 0.1.0
   git push --follow-tags
   ```

   Тег `v0.1.0` запускает `.github/workflows/release.yml`, который выполняет `npm publish
   --provenance --access public`.

5. Проверить установку в чистом каталоге:

   ```bash
   npm install -g kilo-ralph
   kilo-ralph --version
   ```

### 5.2. Способы установки

| Способ | Команда | Когда использовать |
|---|---|---|
| Глобальный плагин | `npm i -g kilo-ralph` + `"plugin": ["kilo-ralph"]` в `~/.config/kilo/kilo.json` | Один пакет на все проекты. |
| Проектный плагин | `npm i -D kilo-ralph` + `"plugin": ["kilo-ralph"]` в `.kilo/kilo.json` | Фиксированная версия в команде/CI. |
| Локальная сборка | `"plugin": ["file:///.../dist/index.js"]` | Разработка плагина. |
| Копирование | `dist/index.js` → `~/.config/kilo/plugin/ralph.js` | Без npm, аварийный вариант. |
| CLI | `npx kilo-ralph --dir .` | Без запущенного Kilo, отладка, CI. |

### 5.3. Приватный реестр или закрытый код

Если публичный npm не подходит:

- GitHub Packages или приватный npm-реестр;
- release-tarball: `npm pack`, затем `npm install -D ./kilo-ralph-0.1.0.tgz`;
- проверить, что Kilo может разрешить пакет из проектного `node_modules`;
- для CI добавить `.npmrc` с `NODE_AUTH_TOKEN` (не коммитить токен).

### 5.4. Обновление и откат

- Обновление: `npm update -g kilo-ralph` или изменение версии в проекте.
- Откат: установить предыдущую версию (`kilo-ralph@0.0.x`).
- Перед обновлением читать `CHANGELOG.md`, особенно изменения конфига и state.
- Держать `configVersion` в конфиге, чтобы миграции были явными.

## 6. Риски

| Риск | Влияние | Меры |
|---|---|---|
| Supply-chain: плагин выполняется с правами пользователя | Высокое | Пиннинг версий, `--provenance`, review diff, публикация из защищённого CI. |
| `autoApprove: true` | Агент меняет репозиторий без подтверждений | Дефолт `false`, предупреждение, отдельный worktree. |
| Ошибка в промпте закрывает issue раньше времени | Потеря контроля | `closeMode`, review, `closeIssues: false` для критичных фаз. |
| Stale lock | Цикл не запускается | TTL, hostname, `doctor`, команда снятия lock. |
| Дубли PR | Шум в репозитории | Проверка существующего PR по head/base. |
| Разные версии Kilo | Плагин не загружается | Матрица совместимости, `peerDependencies`, smoke-тест на загрузку. |
| Windows-пути и `.cmd` | Команды не запускаются | Отдельные тесты Windows в CI. |
| Утечка данных в лог | Компрометация | Redaction, ограничение размера, `.gitignore`. |
| Пакет и локальная копия расходятся | Непонятное поведение | После миграции удалить локальные копии. |

## 7. Открытые вопросы

1. Имя пакета: `kilo-ralph` или scoped `@<scope>/kilo-ralph`.
2. Лицензия: MIT, Apache-2.0 или проприетарная.
3. Нужна ли поддержка Kilo-плагинов старого формата (`stop.js`)?
4. Должен ли `init` добавлять `.agents/ralph.md` или это ответственность проекта?
5. Нужен ли глобальный `ralph.defaults.json`, или достаточно проектного конфига?
6. Закрывать issue после `kilo run` или только после мержа PR по умолчанию?
7. Поддерживать ли несколько организаций/репозиториев в одном конфиге?
8. Нужен ли telemetry/анонимная статистика (скорее нет).

## 8. Definition of Done

Пакет считается готовым к раскатке, когда:

- [ ] `npm run ci` зелёный на Ubuntu и Windows, Node 20/22.
- [ ] Плагин и CLI используют общее ядро.
- [ ] `init` и `doctor` работают в чистом проекте.
- [ ] Есть unit- и integration-тесты цикла с фейковыми `gh`/`kilo`.
- [ ] `npm pack --dry-run` содержит только `dist`, `templates`, `README.md`.
- [ ] README описывает все способы установки и миграции.
- [ ] Пилотный проект прошёл полный цикл фазы.
- [ ] В `iico-integration` не осталось локальной копии плагина.
- [ ] Выпущен `CHANGELOG.md` и версия `0.1.0`.

## 9. Оценка

| Фаза | Оценка |
|---|---|
| 0. Bootstrap | 0.5 дня |
| 1. Общее ядро | 1–2 дня |
| 2. Переносимость | 1 день |
| 3. `init`/`doctor` | 1 день |
| 4. Надёжность | 1–2 дня |
| 5. Тесты | 1–2 дня |
| 6. Документация | 1 день |
| 7. Пилот | 1 день |
| 8. Раскатка | 0.5–1 день |
| **Итого** | **8–12 дней** |

Оценка предполагает одного разработчика и отсутствие блокеров со стороны npm/GitHub.
