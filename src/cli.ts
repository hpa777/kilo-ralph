#!/usr/bin/env node
import { homedir } from "node:os"
import { resolve } from "node:path"
import { findConfigFile, readConfigFile } from "./core/config.js"
import { createLogger } from "./core/logger.js"
import { createRuntime, currentPhase } from "./core/loop.js"
import { lockFile } from "./core/state.js"
import { createTelegramNotifier } from "./ralph-telegram.mjs"

const dirIndex = process.argv.indexOf("--dir")
if (dirIndex >= 0 && !process.argv[dirIndex + 1]) {
  console.error("--dir требует путь к каталогу проекта")
  process.exit(1)
}
const root = resolve(dirIndex >= 0 ? process.argv[dirIndex + 1] : process.cwd())
const dryRun = process.argv.includes("--dry-run")

const logger = createLogger({
  directory: root,
  writeLine: (message) => console.log(message),
  writeRaw: (text) => process.stdout.write(text),
})

function fail(message: string): never {
  logger.log(`💥 ${message}`)
  process.exit(1)
}

async function main(): Promise<void> {
  const file = findConfigFile(root, process.env)
  if (!file) fail("ralph.config.json не найден: ожидается .agents/ralph.config.json")
  const config = readConfigFile(file)
  if (!config) fail(`не удалось прочитать ${file}`)
  if (!config.active) fail('цикл выключен: поставьте "active": true в .agents/ralph.config.json')

  const runtime = createRuntime({
    directory: root,
    env: process.env,
    logger,
    platform: process.platform,
    homeDir: homedir(),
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
    console.log(runtime.renderPrompt(template, { ...phase, milestone: milestone.title }))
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
    fail(`ralph уже выполняется${pid}; удалите ${lockFile(root)}, если это не так`)
  }
}

main().catch((error: unknown) => {
  logger.log(`💥 ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  process.exit(1)
})
