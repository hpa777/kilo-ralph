#!/usr/bin/env node
import { homedir } from "node:os"
import { resolve } from "node:path"
import { loadConfig } from "./core/config.js"
import { createLogger } from "./core/logger.js"
import { createRuntime, currentPhase } from "./core/loop.js"
import { lockFile, resolveStateDir } from "./core/state.js"
import { createTelegramNotifier } from "./ralph-telegram.mjs"

const dirIndex = process.argv.indexOf("--dir")
if (dirIndex >= 0 && !process.argv[dirIndex + 1]) {
  console.error("--dir требует путь к каталогу проекта")
  process.exit(1)
}
const root = resolve(dirIndex >= 0 ? process.argv[dirIndex + 1] : process.cwd())
const dryRun = process.argv.includes("--dry-run")
const home = homedir()

let logger = createLogger({
  directory: root,
  writeLine: (message) => console.log(message),
  writeRaw: (text) => process.stdout.write(text),
})

async function main(): Promise<void> {
  const loaded = loadConfig(root, process.env, { homeDir: home })
  const config = loaded.status === "ok" ? loaded.config : null
  logger = createLogger({
    directory: root,
    stateDir: resolveStateDir(root, config),
    writeLine: (message) => console.log(message),
    writeRaw: (text) => process.stdout.write(text),
  })

  function fail(message: string): never {
    logger.log(`💥 ${message}`)
    process.exit(1)
  }

  if (loaded.status === "missing") {
    fail("ralph.config.json не найден: ожидается .agents/ralph.config.json")
  }
  if (loaded.status === "invalid") {
    fail(`ошибка конфигурации ${loaded.file}:\n- ${loaded.errors.join("\n- ")}`)
  }
  for (const warning of loaded.warnings) logger.log(`⚠️ ${warning}`)
  if (!config) fail("не удалось прочитать ralph.config.json")
  if (!config.active) fail('цикл выключен: поставьте "active": true в .agents/ralph.config.json')

  const runtime = createRuntime({
    directory: root,
    env: process.env,
    logger,
    platform: process.platform,
    homeDir: home,
    pid: process.pid,
    now: () => new Date(),
    notifierFactory: ({ getConfig, state, saveState, log }) =>
      createTelegramNotifier({
        getConfig,
        state,
        saveState,
        log,
        env: process.env,
      }),
  })

  const state = runtime.readState()
  const template = config.prompt ?? config.propmt ?? ""
  if (!template.trim()) fail("prompt не задан в ralph.config.json")

  if (dryRun) {
    const phase = currentPhase(config, state)
    if (!phase) fail("все фазы уже завершены; удалите .agents/ralph.iterations.json")
    const milestone = await runtime.resolveMilestone(phase.milestone)
    console.log(`Фаза ${state.phaseIndex + 1}, milestone: ${milestone.title}`)
    console.log(`Ветка: ${phase.branch ?? "—"}`)
    console.log("Промпт:")
    console.log(
      runtime.renderPrompt(
        template,
        { ...phase, milestone: milestone.title },
        undefined,
        { baseBranch: config.baseBranch },
      ),
    )
    return
  }

  let result
  try {
    result = await runtime.runLoop({ resetProgress: true, logStart: true })
  } catch {
    process.exit(1)
  }

  if (result.status === "inactive") {
    fail('цикл выключен: поставьте "active": true в .agents/ralph.config.json')
  }
  if (result.status === "locked") {
    const pid = result.pid !== null ? ` (pid ${result.pid})` : ""
    fail(
      `ralph уже выполняется${pid}; удалите ${lockFile(root, resolveStateDir(root, config))}, если это не так`,
    )
  }
}

main().catch((error: unknown) => {
  logger.log(`💥 ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  process.exit(1)
})
