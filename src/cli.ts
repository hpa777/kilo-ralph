#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { loadConfig } from "./core/config.js"
import { createLogger } from "./core/logger.js"
import { createRuntime, currentPhase, nodeExecFile } from "./core/loop.js"
import { lockFile, resolveStateDir } from "./core/state.js"
import { formatDoctorReport, runDoctor } from "./doctor.js"
import { describeInitFile, runInit } from "./init.js"
import { createTelegramNotifier } from "./ralph-telegram.mjs"

type CommandName = "run" | "init" | "doctor"

const USAGE = `kilo-ralph — автономный цикл по GitHub issues

Использование:
  kilo-ralph [run] [--dir <path>] [--dry-run]
  kilo-ralph init [--dir <path>] [--force] [--template <path>] [--no-gitignore]
  kilo-ralph doctor [--dir <path>] [--json]

Команды:
  run (по умолчанию)  запустить цикл по issues
  init                создать .agents/ralph.config.json, .agents/ralph.md и записи .gitignore
  doctor              проверить Node.js, git, gh, авторизацию, kilo, конфиг, milestone и issues

Опции:
  --dir <path>        каталог проекта (по умолчанию текущий)
  --dry-run           показать фазу и промпт, не запуская kilo
  --force             перезаписать существующие файлы (init)
  --template <path>   свой шаблон конфига или каталог шаблонов (init)
  --no-gitignore      не изменять .gitignore (init)
  --json              вывести отчёт doctor в JSON
  --help, -h          показать справку
  --version, -v       показать версию`

function parseCommand(argv: string[]): { command: CommandName; args: string[] } {
  const args = [...argv]
  const first = args[0]
  if (!first || first.startsWith("-")) return { command: "run", args }
  if (first !== "run" && first !== "init" && first !== "doctor") {
    throw new Error(`неизвестная команда "${first}". Используйте --help для справки`)
  }
  args.shift()
  return { command: first, args }
}

function optionValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith("-")) throw new Error(`${flag} требует значение`)
  return value
}

function validateFlags(args: string[], booleanFlags: string[], valueFlags: string[]): void {
  for (let index = 0; index < args.length; index++) {
    const token = args[index]
    if (!token.startsWith("-")) {
      throw new Error(`лишний аргумент "${token}"`)
    }
    if (booleanFlags.includes(token)) continue
    if (valueFlags.includes(token)) {
      index++
      continue
    }
    throw new Error(`неизвестная опция "${token}". Используйте --help для справки`)
  }
}

function resolveDirectory(args: string[]): string {
  const value = optionValue(args, "--dir")
  return resolve(value ?? process.cwd())
}

function readVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8")
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : "unknown"
  } catch {
    return "unknown"
  }
}

async function runInitCommand(args: string[]): Promise<void> {
  validateFlags(args, ["--force", "--no-gitignore", "--help", "-h"], ["--dir", "--template"])
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE)
    return
  }
  const directory = resolveDirectory(args)
  const templateValue = optionValue(args, "--template")
  const result = runInit({
    directory,
    force: args.includes("--force"),
    gitignore: !args.includes("--no-gitignore"),
    templatePath: templateValue ? resolve(process.cwd(), templateValue) : undefined,
  })

  for (const file of result.files) {
    console.log(describeInitFile(file, result.directory))
  }
  if (result.gitignore === "updated") {
    console.log("✅ .gitignore обновлён")
  } else if (result.gitignore === "unchanged") {
    console.log("ℹ️ .gitignore уже содержит записи ralph")
  } else {
    console.log("ℹ️ .gitignore не изменён")
  }
  for (const warning of result.warnings) console.log(`⚠️ ${warning}`)
  for (const hint of result.hints) console.log(`ℹ️ ${hint}`)
  for (const error of result.errors) console.log(`❌ ${error}`)
  if (!result.ok) process.exitCode = 1
}

async function runDoctorCommand(args: string[]): Promise<void> {
  validateFlags(args, ["--json", "--help", "-h"], ["--dir"])
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE)
    return
  }
  const directory = resolveDirectory(args)
  const report = await runDoctor({
    directory,
    env: process.env,
    homeDir: homedir(),
    platform: process.platform,
    now: () => new Date(),
    execFile: nodeExecFile,
  })
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    console.log(formatDoctorReport(report))
  }
  if (!report.ok) process.exitCode = 1
}

async function runLoopCommand(args: string[]): Promise<void> {
  validateFlags(args, ["--dry-run", "--help", "-h"], ["--dir"])
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE)
    return
  }
  const root = resolveDirectory(args)
  const dryRun = args.includes("--dry-run")
  const home = homedir()

  let logger = createLogger({
    directory: root,
    writeLine: (message) => console.log(message),
    writeRaw: (text) => process.stdout.write(text),
  })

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

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(readVersion())
    return
  }
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE)
    return
  }
  const { command, args } = parseCommand(argv)
  if (command === "init") return runInitCommand(args)
  if (command === "doctor") return runDoctorCommand(args)
  return runLoopCommand(args)
}

main().catch((error: unknown) => {
  console.error(`💥 ${error instanceof Error ? (error.message ?? String(error)) : String(error)}`)
  process.exit(1)
})
