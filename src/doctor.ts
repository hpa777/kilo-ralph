import { createGitHub, type GitHub, type MilestoneRef } from "./core/github.js"
import { createKilo, type Kilo, type SpawnFn } from "./core/kilo.js"
import { currentPhase, nodeExecFile } from "./core/loop.js"
import { createStateStore } from "./core/state.js"
import { runPreflight } from "./core/preflight.js"
import { loadConfig } from "./core/config.js"
import type { Config, ExecFile, Logger, Phase } from "./core/types.js"

export type DoctorStatus = "ok" | "warn" | "fail"

export type DoctorCheckName =
  | "node"
  | "config"
  | "git"
  | "gh"
  | "gh-auth"
  | "kilo"
  | "milestone"
  | "issues"

export type DoctorCheck = {
  name: DoctorCheckName
  status: DoctorStatus
  detail: string
}

export type DoctorReport = {
  ok: boolean
  directory: string
  checks: DoctorCheck[]
}

export type DoctorOptions = {
  directory: string
  env: NodeJS.ProcessEnv
  homeDir: string
  platform: NodeJS.Platform
  nodeVersion?: string
  now?: () => Date
  execFile?: ExecFile
  kilo?: Pick<Kilo, "resolveKilo">
  github?: Pick<GitHub, "resolveMilestone" | "listIssues">
}

const noopLogger: Logger = {
  log: () => {},
  raw: () => {},
}

const unusedSpawn: SpawnFn = () => {
  throw new Error("spawn не используется в doctor")
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .split(/\r?\n/)[0]
    ?.trim() ?? String(error)
}

function nodeMajor(version: string): number {
  const match = version.replace(/^v/i, "").match(/^(\d+)/)
  return match ? Number(match[1]) : 0
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const directory = options.directory
  const execFile = options.execFile ?? nodeExecFile
  const checks: DoctorCheck[] = []
  const record = (name: DoctorCheckName, status: DoctorStatus, detail: string): void => {
    checks.push({ name, status, detail })
  }

  const nodeVersion = (options.nodeVersion ?? process.versions.node).replace(/^v/i, "")
  if (nodeMajor(nodeVersion) >= 20) {
    record("node", "ok", `Node.js ${nodeVersion} (требуется >= 20)`)
  } else {
    record("node", "fail", `Node.js ${nodeVersion} не поддерживается: требуется >= 20`)
  }

  let config: Config | null = null
  let phase: Phase | null = null
  const loaded = loadConfig(directory, options.env, { homeDir: options.homeDir })
  if (loaded.status === "missing") {
    record(
      "config",
      "fail",
      "конфиг не найден: ожидается .agents/ralph.config.json (запустите kilo-ralph init)",
    )
  } else if (loaded.status === "invalid") {
    record("config", "fail", `ошибка конфигурации ${loaded.file}: ${loaded.errors.join("; ")}`)
  } else {
    config = loaded.config
    const suffix = loaded.defaultsMerged ? " (с глобальными defaults)" : ""
    record("config", "ok", `конфиг: ${loaded.file}${suffix}`)
    for (const warning of loaded.warnings) record("config", "warn", warning)
    if (config.active !== true) {
      record("config", "warn", 'цикл выключен: поставьте "active": true в конфиге')
    }
    const prompt = config.prompt ?? config.propmt ?? ""
    if (!prompt.trim()) {
      record("config", "fail", "prompt не задан в конфиге")
    }
    const state = createStateStore(directory, config).read()
    phase = currentPhase(config, state)
  }

  const kilo =
    options.kilo ??
    createKilo({
      directory,
      env: options.env,
      logger: noopLogger,
      execFile,
      spawn: unusedSpawn,
      platform: options.platform,
      homeDir: options.homeDir,
    })

  const preflight = await runPreflight({ directory, execFile, kilo })
  for (const check of preflight.checks) {
    record(check.name, check.ok ? "ok" : "fail", check.detail)
  }
  const ghUsable =
    preflight.checks.find((check) => check.name === "gh")?.ok === true &&
    preflight.checks.find((check) => check.name === "gh-auth")?.ok === true

  if (!config) {
    record("milestone", "warn", "не проверено: конфиг не прочитан")
    record("issues", "warn", "не проверено: конфиг не прочитан")
  } else if (!phase) {
    record("milestone", "warn", "все фазы завершены — проверять milestone нечего")
    record("issues", "warn", "все фазы завершены — открытых issues для проверки нет")
  } else if (!phase.milestone.trim()) {
    record("milestone", "fail", "milestone не задан для текущей фазы")
    record("issues", "warn", "не проверено: milestone не задан")
  } else if (!ghUsable) {
    record("milestone", "warn", "не проверено: gh недоступен или не авторизован")
    record("issues", "warn", "не проверено: gh недоступен или не авторизован")
  } else {
    const github =
      options.github ??
      createGitHub(directory, execFile, noopLogger)
    const state = createStateStore(directory, config).read()
    let resolved: MilestoneRef | null = null
    try {
      resolved = await github.resolveMilestone(phase.milestone)
      record(
        "milestone",
        "ok",
        `milestone «${resolved.title}» (фаза ${state.phaseIndex + 1})`,
      )
    } catch (error) {
      record(
        "milestone",
        "fail",
        `milestone «${phase.milestone}» не найден: ${errorMessage(error)}`,
      )
    }

    if (!resolved) {
      record("issues", "warn", "не проверено: milestone не разрешён")
    } else {
      try {
        const issues = await github.listIssues(resolved.filter)
        record("issues", "ok", `открытых issues: ${issues.length}`)
      } catch (error) {
        record("issues", "fail", `не удалось получить issues: ${errorMessage(error)}`)
      }
    }
  }

  return {
    ok: checks.every((check) => check.status !== "fail"),
    directory,
    checks,
  }
}

const CHECK_LABELS: Record<DoctorCheckName, string> = {
  node: "Node.js",
  config: "Конфиг",
  git: "git",
  gh: "gh",
  "gh-auth": "gh auth",
  kilo: "kilo",
  milestone: "Milestone",
  issues: "Issues",
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = report.checks.map((check) => {
    const icon = check.status === "ok" ? "✅" : check.status === "warn" ? "⚠️" : "❌"
    return `${icon} ${CHECK_LABELS[check.name]}: ${check.detail}`
  })
  const failures = report.checks.filter((check) => check.status === "fail").length
  const warnings = report.checks.filter((check) => check.status === "warn").length
  lines.push("")
  lines.push(report.ok ? "✅ Проверка пройдена" : `❌ Найдено проблем: ${failures}`)
  if (warnings > 0) lines.push(`⚠️ Предупреждений: ${warnings}`)
  return lines.join("\n")
}
