# AGENTS.md

Kilo plugin + CLI that runs an autonomous GitHub issue loop (`session.idle` -> pick issue -> `kilo run` -> close issue -> PR -> review/fix -> merge/finalize). Node >= 20, ESM, TypeScript entries (`src/index.ts`, `src/cli.ts`) over a shared TypeScript core in `src/core/`.

## Commands

- Verify everything: `npm run ci` (`typecheck` -> `test` -> `build`). CI runs it on Windows + Linux with Node 20 and 22.
- `npm run typecheck` runs `tsc --noEmit` over `src/**/*.ts` and `tsup.config.ts` only; `src/*.mjs` and `test/` are not typechecked.
- Single test file: `npx vitest run test/telegram.spec.ts`; single test: `npx vitest run -t "name"`.
- `npm run build` (tsup) emits `dist/index.js` (plugin) and `dist/cli.js` (CLI bin). Rebuild before manually loading the plugin via `file:///.../dist/index.js`.

## Architecture / gotchas

- `src/core/` is the single source of truth for the loop, config, state, lock, prompts, git, GitHub, kilo and logging: `types.ts`, `logger.ts`, `state.ts`, `config.ts`, `lock.ts`, `prompt.ts`, `git.ts`, `github.ts`, `kilo.ts`, `loop.ts`. Fix behavior there, not in the entries.
- `src/index.ts` is a thin Kilo plugin entry (`export default { id: "ralph", server }`). It keeps the inline Telegram copy and its exports (`formatTelegramMessage`, `createTelegramNotifier`, etc.) required by `test/telegram.spec.ts` and must remain a single bundleable file (no runtime import of `ralph-telegram.mjs`).
- `src/cli.ts` is a thin standalone CLI entry (`--dir`, `--dry-run`); it imports `src/ralph-telegram.mjs` (typed by `src/ralph-telegram.d.mts`). Telegram logic is duplicated between `src/ralph-telegram.mjs` and `src/index.ts`; change both or parity fails. `src/core/` never imports Telegram.
- Plugin and CLI intentionally differ in state behavior: the plugin calls `runLoop({ resetProgress: false })` and resumes from `.agents/ralph.iterations.json`; the CLI calls `runLoop({ resetProgress: true })`, resetting `count`, `phaseIndex`, `fixAttempts`, `fixPendingReview` while preserving `telegramSent`. The core does not choose the mode.
- Config lookup order: `KILO_RALPH_CONFIG` (relative resolved against the project directory), then `<project>/.agents/ralph.config.json`, then `<project>/.claude/ralph.config.json`. State lives in `<project>/.agents/` (`ralph.iterations.json`, `ralph.lock`, `ralph.log`) and is consumer-project gitignored.
- `src/core/*` must not read `process.cwd()` or `process.env`; entries pass `directory`, `env`, `pid`, `platform`, `homeDir`, clock and logger explicitly. Services are injected so `runStep`/`runLoop` tests use in-memory fakes.
- `ralph.log` holds prompts and agent output; do not commit it. Never commit consumer configs with `"active": true`.
- Keep `templates/ralph.config.example.json` with `"active": false` and the keys asserted by `test/templates.test.mjs`; tests also assert `templates/ralph.md` mentions Issues, branches and UTF-8, and that `skills/{prd,plan,issues}/SKILL.md` and `commands/research.md` exist.
- `package.json` `files` limits the published package to `dist`, `templates`, `skills`, `commands`, `README.md`; add new shipped assets there.
- Release: pushing a `v*` tag runs `npm publish --provenance --access public` after `npm run ci`. Version lives in `package.json` (currently 0.2.0).

## Conventions

- User-facing logs, errors, prompts and Telegram messages are in Russian; keep them Russian. Review verdict parsing depends on the `RALPH_REVIEW_VERDICT: APPROVE|CHANGES_REQUESTED` marker and fallback `### Итог` logic in `parseVerdict`.
- Prompt templates use `{milestone}`, `{branch}`, `{issue}`, `{title}`, plus `{pr}`, `{url}`, `{iteration}`, `{maxIterations}`; default prompts live only in `src/core/prompt.ts`. `config.propmt` is kept as a legacy alias for `prompt`; don't remove it.
- Windows/PowerShell 5.1 quirks are hard requirements: all text is UTF-8, PowerShell defaults break Cyrillic; `src/core/kilo.ts` handles `kilo.cmd`/`.bat` via shell and `quoteForShell`, kills child trees via `taskkill`, and resolves `kilo.exe` from VS Code extension dirs when not on `PATH`.
- Child `kilo run` processes receive `KILO_RALPH_CHILD=1` to disable recursive plugin activation; preserve this in new spawn paths.
- Tests in `test/core/*.spec.ts` cover the core without real `gh`/`kilo`; `test/telegram.spec.ts` and `test/templates.test.mjs` are invariants and must not be relaxed.
