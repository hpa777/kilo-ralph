#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { homedir, hostname as osHostname } from "node:os"
import { resolve } from "node:path"
import { loadConfig } from "./core/config.js"
import { createLogger, secretsFromEnv } from "./core/logger.js"
import { createRuntime, currentPhase, nodeExecFile } from "./core/loop.js"
import { lockFile, resolveStateDir } from "./core/state.js"
import { formatDoctorReport, runDoctor } from "./doctor.js"
import { describeInitFile, runInit } from "./init.js"
import { createTelegramNotifier } from "./ralph-telegram.mjs"
import { registerProcessSignals } from "./signals.js"

type CommandName = "run" | "init" | "doctor"

const EXIT_ERROR = 1
const EXIT_USAGE = 2
const EXIT_LOCKED = 3
const EXIT_INACTIVE = 4

const USAGE = `kilo-ralph — автономный цикл по GitHub issues

Использование:
  kilo-ralph [run] [--dir <path>] [--dry-run] [--once] [--phase <N>] [--reset] [--json]
  kilo-ralph init [--dir <path>] [--force] [--template <path>] [--no-gitignore]
  kilo-ralph doctor [--dir <path>] [--json]

Команды:
  run (по умолчанию)  запустить цикл по issues
  init                создать .agents/ralph.config.json, .agents/ralph.md и записи .gitignore
  doctor              проверить Node.js, git, gh, авторизацию, kilo, конфиг, milestone и issues

Опции:
  --dir <path>        каталог проекта (по умолчанию текущий)
  --dry-run           показать фазу и промпт, не запуская kilo
  --once              выполнить один шаг цикла и выйти
  --phase <N>         начать с фазы N (нумерация с 1)
  --reset             сбросить прогресс state перед запуском
  --json              вывести результат run/doctor в JSON (логи run пишутся в stderr)
  --force             перезаписать существующие файлы (init)
  --template <path>   свой шаблон конфига или каталог шаблонов (init)
  --no-gitignore      не изменять .gitignore (init)
  --help, -h          показать справку
  --version, -v       показать версию

Коды выхода:
  0  успех
  1  ошибка выполнения
  2  ошибка аргументов или конфигурации
  3  цикл уже выполняется (lock)
  4  цикл выключен (active=false)`

class CliUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CliUsageError"
  }
}

function parseCommand(argv: string[]): { command: CommandName; args: string[] } {
  const args = [...argv]
  const first = args[0]
  if (!first || first.startsWith("-")) return { command: "run", args }
  if (first !== "run" && first !== "init" && first !== "doctor") {
    throw new CliUsageError(`неизвестная команда "${first}". Используйте --help для справки`)
  }
  args.shift()
  return { command: first, args }
}

function optionValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith("-")) throw new CliUsageError(`${flag} требует значение`)
  return value
}

function validateFlags(args: string[], booleanFlags: string[], valueFlags: string[]): void {
  for (let index = 0; index < args.length; index++) {
    const token = args[index]
    if (!token.startsWith("-")) {
      throw new CliUsageError(`лишний аргумент "${token}"`)
    }
    if (booleanFlags.includes(token)) continue
    if (valueFlags.includes(token)) {
      index++
      continue
    }
    throw new CliUsageError(`неизвестная опция "${token}". Используйте --help для справки`)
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message ?? String(error) : String(error)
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
  if (!result.ok) process.exitCode = EXIT_ERROR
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
  if (!report.ok) process.exitCode = EXIT_ERROR
}

async function runLoopCommand(args: string[]): Promise<void> {
  validateFlags(
    args,
    ["--dry-run", "--once", "--reset", "--json", "--help", "-h"],
    ["--dir", "--phase"],
  )
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE)
    return
  }
  const root = resolveDirectory(args)
  const dryRun = args.includes("--dry-run")
  const once = args.includes("--once")
  const reset = args.includes("--reset")
  const json = args.includes("--json")
  const phaseValue = optionValue(args, "--phase")
  const home = homedir()
  const secrets = secretsFromEnv(process.env)

  let phaseNumber: number | undefined
  if (phaseValue !== undefined) {
    phaseNumber = Number(phaseValue)
    if (!Number.isInteger(phaseNumber) || phaseNumber < 1) {
      throw new CliUsageError("--phase требует положительное целое число (номер фазы с 1)")
    }
  }

  function buildLogger(stateDirectory?: string) {
    return createLogger({
      directory: root,
      stateDir: stateDirectory,
      secrets,
      writeLine: (message) => {
        if (json) console.error(message)
        else console.log(message)
      },
      writeRaw: (text) => {
        if (json) process.stderr.write(text)
        else process.stdout.write(text)
      },
    })
  }

  let logger = buildLogger()

  const loaded = loadConfig(root, process.env, { homeDir: home })
  const config = loaded.status === "ok" ? loaded.config : null
  logger = buildLogger(resolveStateDir(root, config))

  function fail(message: string, code: number = EXIT_ERROR): never {
    logger.log(`💥 ${message}`)
    process.exit(code)
  }

  if (loaded.status === "missing") {
    fail("ralph.config.json не найден: ожидается .agents/ralph.config.json", EXIT_USAGE)
  }
  if (loaded.status === "invalid") {
    fail(`ошибка конфигурации ${loaded.file}:\n- ${loaded.errors.join("\n- ")}`, EXIT_USAGE)
  }
  const logWarnings = (): void => {
    for (const warning of loaded.warnings) logger.log(`⚠️ ${warning}`)
  }
  if (!config) fail("не удалось прочитать ralph.config.json", EXIT_USAGE)
  if (!config.active) {
    logWarnings()
    fail('цикл выключен: поставьте "active": true в .agents/ralph.config.json', EXIT_INACTIVE)
  }

  let phaseIndex: number | undefined
  if (phaseNumber !== undefined) {
    if (Array.isArray(config.phases)) {
      if (phaseNumber > config.phases.length) {
        throw new CliUsageError(
          `фаза ${phaseNumber} не существует: в конфиге ${config.phases.length} фаз`,
        )
      }
    } else if (phaseNumber > 1) {
      throw new CliUsageError(`фаза ${phaseNumber} не существует: в конфиге не задан phases`)
    }
    phaseIndex = phaseNumber - 1
  }

  const runtime = createRuntime({
    directory: root,
    env: process.env,
    logger,
    platform: process.platform,
    homeDir: home,
    pid: process.pid,
    hostname: osHostname(),
    now: () => new Date(),
    registerSignals: registerProcessSignals,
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
    const effectivePhaseIndex = phaseIndex ?? (reset ? 0 : state.phaseIndex)
    const phase = currentPhase(config, { ...state, phaseIndex: effectivePhaseIndex })
    if (!phase) fail("все фазы уже завершены; удалите .agents/ralph.iterations.json")
    const milestone = await runtime.resolveMilestone(phase.milestone)
    const prompt = runtime.renderPrompt(
      template,
      { ...phase, milestone: milestone.title },
      undefined,
      { baseBranch: config.baseBranch },
    )
    if (json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            mode: "dry-run",
            directory: root,
            phase: effectivePhaseIndex + 1,
            milestone: milestone.title,
            branch: phase.branch ?? null,
            prompt,
          },
          null,
          2,
        )}\n`,
      )
    } else {
      console.log(`Фаза ${effectivePhaseIndex + 1}, milestone: ${milestone.title}`)
      console.log(`Ветка: ${phase.branch ?? "—"}`)
      console.log("Промпт:")
      console.log(prompt)
    }
    return
  }

  let result
  try {
    result = await runtime.runLoop({
      resetProgress: reset,
      logStart: true,
      once,
      phaseIndex,
    })
  } catch (error) {
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ status: "error", directory: root, message: errorMessage(error) })}\n`,
      )
    }
    process.exit(EXIT_ERROR)
  }

  if (result.status === "inactive") {
    if (json) process.stdout.write(`${JSON.stringify(result)}\n`)
    fail('цикл выключен: поставьте "active": true в .agents/ralph.config.json', EXIT_INACTIVE)
  }
  if (result.status === "locked") {
    if (json) process.stdout.write(`${JSON.stringify(result)}\n`)
    const pid = result.pid !== null ? ` (pid ${result.pid})` : ""
    fail(
      `ralph уже выполняется${pid}; удалите ${lockFile(root, resolveStateDir(root, config))}, если это не так`,
      EXIT_LOCKED,
    )
  }
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        ...result,
        directory: root,
        phase: runtime.readState().phaseIndex + 1,
      })}\n`,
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
  console.error(`💥 ${errorMessage(error)}`)
  process.exit(error instanceof CliUsageError ? EXIT_USAGE : EXIT_ERROR)
})
