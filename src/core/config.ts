import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { stateDir } from "./state.js"
import type { Config } from "./types.js"

export const CONFIG_NAME = "ralph.config.json"
export const CURRENT_CONFIG_VERSION = 1

const GLOBAL_DEFAULTS_SEGMENTS = [".config", "kilo", "ralph.defaults.json"]

export const CONFIG_KEYS = [
  "configVersion",
  "active",
  "stateDir",
  "baseBranch",
  "lockTtlMinutes",
  "runTimeoutMs",
  "telegramEnabled",
  "telegramEvents",
  "milestone",
  "branch",
  "phases",
  "prompt",
  "propmt",
  "prPrompt",
  "reviewPrompt",
  "model",
  "reviewModel",
  "reviewFallbackModel",
  "reviewTimeoutMs",
  "fixEnabled",
  "fixPrompt",
  "fixModel",
  "fixMaxIterations",
  "fixTimeoutMs",
  "finalizeEnabled",
  "finalizePrompt",
  "finalizeModel",
  "finalizeTimeoutMs",
  "maxRepeatedToolCalls",
  "agent",
  "maxIterations",
  "maxSteps",
  "autoApprove",
  "closeIssues",
  "closeMode",
  "switchBranch",
] as const

const PHASE_KEYS = ["milestone", "branch", "fixEnabled", "finalizeEnabled"] as const

const BOOLEAN_KEYS = [
  "active",
  "telegramEnabled",
  "fixEnabled",
  "finalizeEnabled",
  "autoApprove",
  "closeIssues",
  "switchBranch",
] as const

const STRING_KEYS = [
  "stateDir",
  "baseBranch",
  "milestone",
  "branch",
  "prompt",
  "propmt",
  "prPrompt",
  "reviewPrompt",
  "model",
  "reviewModel",
  "reviewFallbackModel",
  "fixPrompt",
  "fixModel",
  "finalizePrompt",
  "finalizeModel",
  "agent",
] as const

const POSITIVE_NUMBER_KEYS = [
  "lockTtlMinutes",
  "runTimeoutMs",
  "reviewTimeoutMs",
  "fixTimeoutMs",
  "finalizeTimeoutMs",
] as const

const POSITIVE_INTEGER_KEYS = [
  "fixMaxIterations",
  "maxRepeatedToolCalls",
  "maxIterations",
  "maxSteps",
] as const

const SAFE_DEFAULTS_BLOCKLIST = new Set([
  "active",
  "prompt",
  "propmt",
  "milestone",
  "branch",
  "phases",
])

export class ConfigError extends Error {
  readonly errors: string[]
  readonly file: string | null

  constructor(errors: string[], file: string | null = null) {
    super(
      file
        ? `Ошибка конфигурации ${file}:\n- ${errors.join("\n- ")}`
        : `Ошибка конфигурации:\n- ${errors.join("\n- ")}`,
    )
    this.name = "ConfigError"
    this.errors = errors
    this.file = file
  }
}

export function globalDefaultsFile(homeDir: string): string {
  return join(homeDir, ...GLOBAL_DEFAULTS_SEGMENTS)
}

export function findConfigFile(
  directory: string,
  env: NodeJS.ProcessEnv,
  homeDir?: string,
): string | null {
  const override = env.KILO_RALPH_CONFIG
  if (override) return isAbsolute(override) ? override : resolve(directory, override)
  const projectFile = [
    join(stateDir(directory), CONFIG_NAME),
    join(directory, ".claude", CONFIG_NAME),
  ].find((file) => existsSync(file))
  if (projectFile) return projectFile
  if (homeDir) {
    const defaultsFile = globalDefaultsFile(homeDir)
    if (existsSync(defaultsFile)) return defaultsFile
  }
  return null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function readConfigFile(file: string): Config | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown
    return isPlainObject(parsed) ? (parsed as Config) : null
  } catch {
    return null
  }
}

function parseJsonFile(file: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  let text: string
  try {
    text = readFileSync(file, "utf8").replace(/^\uFEFF/, "")
  } catch (error) {
    return {
      ok: false,
      reason: `не удалось прочитать файл: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (error) {
    return {
      ok: false,
      reason: `некорректный JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function sanitizeDefaults(input: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (SAFE_DEFAULTS_BLOCKLIST.has(key)) continue
    safe[key] = value
  }
  return safe
}

function describeType(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "массив"
  if (typeof value === "string") return "строка"
  if (typeof value === "number") return "число"
  if (typeof value === "boolean") return "boolean"
  return typeof value
}

export type ConfigValidationResult = {
  config: Config
  warnings: string[]
}

export function validateConfig(raw: unknown, file: string | null = null): ConfigValidationResult {
  const errors: string[] = []
  const warnings: string[] = []

  if (!isPlainObject(raw)) {
    throw new ConfigError(["конфиг должен быть JSON-объектом"], file)
  }

  const input = raw as Record<string, unknown>
  const knownKeys = new Set<string>(CONFIG_KEYS)
  for (const key of Object.keys(input)) {
    if (!knownKeys.has(key)) warnings.push(`неизвестный ключ конфига: "${key}"`)
  }

  for (const key of BOOLEAN_KEYS) {
    if (!(key in input)) continue
    const value = input[key]
    if (typeof value !== "boolean") {
      errors.push(`"${key}": ожидается boolean, получено ${describeType(value)}`)
    }
  }

  for (const key of STRING_KEYS) {
    if (!(key in input)) continue
    const value = input[key]
    if (typeof value !== "string") {
      errors.push(`"${key}": ожидается строка, получено ${describeType(value)}`)
    }
  }

  for (const key of POSITIVE_NUMBER_KEYS) {
    if (!(key in input)) continue
    const value = input[key]
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      errors.push(`"${key}": ожидается положительное число, получено ${describeType(value)}`)
    }
  }

  for (const key of POSITIVE_INTEGER_KEYS) {
    if (!(key in input)) continue
    const value = input[key]
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      errors.push(`"${key}": ожидается положительное целое число, получено ${describeType(value)}`)
    }
  }

  if ("configVersion" in input) {
    const value = input.configVersion
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      errors.push(`"configVersion": ожидается положительное целое число, получено ${describeType(value)}`)
    } else if (value > CURRENT_CONFIG_VERSION) {
      errors.push(
        `"configVersion": версия ${value} не поддерживается (максимум ${CURRENT_CONFIG_VERSION})`,
      )
    }
  }

  if ("closeMode" in input) {
    const value = input.closeMode
    if (value !== "after-run" && value !== "after-merge") {
      errors.push(
        `"closeMode": ожидается "after-run" или "after-merge", получено ${JSON.stringify(value)}`,
      )
    }
  }

  if (input.autoApprove === true) {
    warnings.push(
      '"autoApprove": true — агент выполняет инструменты без подтверждения; запускайте цикл в отдельной ветке или worktree',
    )
  }

  if ("telegramEvents" in input) {
    const value = input.telegramEvents
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      errors.push(`"telegramEvents": ожидается массив строк, получено ${describeType(value)}`)
    }
  }

  if ("phases" in input) {
    const phases = input.phases
    if (!Array.isArray(phases)) {
      errors.push(`"phases": ожидается массив фаз, получено ${describeType(phases)}`)
    } else {
      const knownPhaseKeys = new Set<string>(PHASE_KEYS)
      phases.forEach((phase, index) => {
        const prefix = `phases[${index}]`
        if (!isPlainObject(phase)) {
          errors.push(`"${prefix}": ожидается объект фазы, получено ${describeType(phase)}`)
          return
        }
        for (const key of Object.keys(phase)) {
          if (!knownPhaseKeys.has(key)) {
            warnings.push(`неизвестный ключ фазы "${prefix}.${key}"`)
          }
        }
        if (!("milestone" in phase)) {
          errors.push(`"${prefix}.milestone": обязательное поле`)
        } else if (typeof phase.milestone !== "string") {
          errors.push(
            `"${prefix}.milestone": ожидается строка, получено ${describeType(phase.milestone)}`,
          )
        }
        if ("branch" in phase && typeof phase.branch !== "string") {
          errors.push(
            `"${prefix}.branch": ожидается строка, получено ${describeType(phase.branch)}`,
          )
        }
        for (const key of ["fixEnabled", "finalizeEnabled"] as const) {
          if (key in phase && typeof phase[key] !== "boolean") {
            errors.push(
              `"${prefix}.${key}": ожидается boolean, получено ${describeType(phase[key])}`,
            )
          }
        }
      })
    }
  }

  if (errors.length > 0) throw new ConfigError(errors, file)

  return { config: input as Config, warnings }
}

export type ConfigLoadResult =
  | { status: "missing" }
  | { status: "invalid"; file: string; errors: string[] }
  | {
      status: "ok"
      file: string
      config: Config
      warnings: string[]
      defaultsMerged: boolean
    }

export function loadConfig(
  directory: string,
  env: NodeJS.ProcessEnv,
  options: { homeDir?: string } = {},
): ConfigLoadResult {
  const file = findConfigFile(directory, env, options.homeDir)
  if (!file) return { status: "missing" }
  if (!existsSync(file)) {
    return { status: "invalid", file, errors: ["файл конфигурации не найден"] }
  }

  const parsed = parseJsonFile(file)
  if (!parsed.ok) return { status: "invalid", file, errors: [parsed.reason] }
  if (!isPlainObject(parsed.value)) {
    return { status: "invalid", file, errors: ["конфиг должен быть JSON-объектом"] }
  }

  const extraWarnings: string[] = []
  const defaultsFile = options.homeDir ? globalDefaultsFile(options.homeDir) : null
  const isDefaultsFile =
    defaultsFile !== null && resolve(file) === resolve(defaultsFile)
  let merged: Record<string, unknown> = { ...parsed.value }
  let defaultsMerged = false

  if (!isDefaultsFile && defaultsFile && existsSync(defaultsFile)) {
    const defaultsParsed = parseJsonFile(defaultsFile)
    if (defaultsParsed.ok && isPlainObject(defaultsParsed.value)) {
      merged = { ...sanitizeDefaults(defaultsParsed.value), ...merged }
      defaultsMerged = true
    } else {
      extraWarnings.push(
        `глобальные defaults не прочитаны (${defaultsFile}): ${defaultsParsed.ok ? "ожидается JSON-объект" : defaultsParsed.reason}`,
      )
    }
  }

  if (isDefaultsFile) merged = sanitizeDefaults(merged)

  try {
    const result = validateConfig(merged, file)
    return {
      status: "ok",
      file,
      config: result.config,
      warnings: [...extraWarnings, ...result.warnings],
      defaultsMerged,
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      return { status: "invalid", file, errors: error.errors }
    }
    throw error
  }
}

export function readConfig(
  directory: string,
  env: NodeJS.ProcessEnv,
  homeDir?: string,
): Config | null {
  const loaded = loadConfig(directory, env, { homeDir })
  return loaded.status === "ok" ? loaded.config : null
}
