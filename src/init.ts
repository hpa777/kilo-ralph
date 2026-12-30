import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { ConfigError, CURRENT_CONFIG_VERSION, validateConfig } from "./core/config.js"
import { resolveStateDir } from "./core/state.js"
import type { Config } from "./core/types.js"

export const DEFAULT_TEMPLATE_CONFIG = "ralph.config.example.json"
export const DEFAULT_TEMPLATE_AGENT = "ralph.md"

export type InitFileStatus = "created" | "overwritten" | "skipped"

export type InitFileResult = {
  path: string
  status: InitFileStatus
}

export type InitResult = {
  ok: boolean
  directory: string
  files: InitFileResult[]
  gitignore: "updated" | "unchanged" | "skipped"
  hints: string[]
  warnings: string[]
  errors: string[]
}

export type InitOptions = {
  directory: string
  force?: boolean
  gitignore?: boolean
  templatePath?: string
  templatesDir?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function defaultTemplatesDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "templates")
}

function readJsonObject(file: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let text: string
  try {
    text = readFileSync(file, "utf8").replace(/^\uFEFF/, "")
  } catch (error) {
    return {
      ok: false,
      error: `не удалось прочитать шаблон ${file}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isPlainObject(parsed)) return { ok: false, error: `шаблон ${file} должен быть JSON-объектом` }
    return { ok: true, value: parsed }
  } catch (error) {
    return {
      ok: false,
      error: `некорректный JSON в шаблоне ${file}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function resolveTemplateSources(
  templatesDir: string,
  templatePath?: string,
): { config: string; agent: string } {
  if (!templatePath) {
    return {
      config: join(templatesDir, DEFAULT_TEMPLATE_CONFIG),
      agent: join(templatesDir, DEFAULT_TEMPLATE_AGENT),
    }
  }
  if (existsSync(templatePath) && statSync(templatePath).isDirectory()) {
    const configCandidate = [DEFAULT_TEMPLATE_CONFIG, "ralph.config.json"]
      .map((name) => join(templatePath, name))
      .find((file) => existsSync(file))
    const agentCandidate = [DEFAULT_TEMPLATE_AGENT]
      .map((name) => join(templatePath, name))
      .find((file) => existsSync(file))
    return {
      config: configCandidate ?? join(templatesDir, DEFAULT_TEMPLATE_CONFIG),
      agent: agentCandidate ?? join(templatesDir, DEFAULT_TEMPLATE_AGENT),
    }
  }
  return {
    config: templatePath,
    agent: join(templatesDir, DEFAULT_TEMPLATE_AGENT),
  }
}

function writeFileResult(
  file: string,
  content: string,
  force: boolean,
): InitFileResult {
  mkdirSync(dirname(file), { recursive: true })
  if (existsSync(file)) {
    if (!force) return { path: file, status: "skipped" }
    writeFileSync(file, content, "utf8")
    return { path: file, status: "overwritten" }
  }
  writeFileSync(file, content, "utf8")
  return { path: file, status: "created" }
}

function gitignoreEntries(directory: string, stateDirAbs: string): string[] {
  const rel = relative(directory, stateDirAbs)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return []
  const prefix = rel.split(sep).join("/")
  return [`${prefix}/ralph.iterations.json`, `${prefix}/ralph.lock`, `${prefix}/ralph.log`]
}

function updateGitignore(
  directory: string,
  entries: string[],
): "updated" | "unchanged" | "skipped" {
  if (entries.length === 0) return "skipped"
  const file = join(directory, ".gitignore")
  const existing = existsSync(file) ? readFileSync(file, "utf8") : ""
  const newline = existing.includes("\r\n") ? "\r\n" : "\n"
  const existingLines = existing.split(/\r?\n/).map((line) => line.trim())
  const missing = entries.filter((entry) => !existingLines.includes(entry))
  if (missing.length === 0) return "unchanged"

  let content = existing
  if (content.length > 0 && !content.endsWith("\n")) content += newline
  if (!existingLines.includes("# kilo-ralph")) {
    if (content.length > 0) content += newline
    content += `# kilo-ralph${newline}`
  }
  content += missing.join(newline) + newline
  writeFileSync(file, content, "utf8")
  return "updated"
}

function tsconfigNeedsExclude(directory: string): boolean {
  const file = join(directory, "tsconfig.json")
  if (!existsSync(file)) return false
  const text = readFileSync(file, "utf8")
  const match = text.match(/"exclude"\s*:\s*\[([\s\S]*?)\]/)
  if (!match) return true
  return !match[1].includes(".kilo")
}

export function runInit(options: InitOptions): InitResult {
  const directory = resolve(options.directory)
  const result: InitResult = {
    ok: false,
    directory,
    files: [],
    gitignore: "skipped",
    hints: [],
    warnings: [],
    errors: [],
  }

  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    result.errors.push(`каталог проекта не найден: ${directory}`)
    return result
  }

  const templatesDir = options.templatesDir ?? defaultTemplatesDir()
  const sources = resolveTemplateSources(templatesDir, options.templatePath)

  const parsed = readJsonObject(sources.config)
  if (!parsed.ok) {
    result.errors.push(parsed.error)
    return result
  }

  const configInput: Record<string, unknown> = {
    configVersion: CURRENT_CONFIG_VERSION,
    ...parsed.value,
    active: false,
  }

  let config: Config
  try {
    const validated = validateConfig(configInput, sources.config)
    config = validated.config
    result.warnings.push(...validated.warnings)
  } catch (error) {
    if (error instanceof ConfigError) {
      result.errors.push(...error.errors.map((item) => `шаблон конфига: ${item}`))
      return result
    }
    result.errors.push(`ошибка проверки шаблона: ${error instanceof Error ? error.message : String(error)}`)
    return result
  }

  let agentTemplate: string
  try {
    agentTemplate = readFileSync(sources.agent, "utf8")
  } catch (error) {
    result.errors.push(
      `не удалось прочитать шаблон ${sources.agent}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return result
  }

  const stateDirAbs = resolveStateDir(directory, config)
  const configFile = join(stateDirAbs, "ralph.config.json")
  const agentFile = join(stateDirAbs, "ralph.md")
  const force = options.force === true

  result.files.push(
    writeFileResult(configFile, `${JSON.stringify(config, null, 2)}\n`, force),
  )
  result.files.push(writeFileResult(agentFile, agentTemplate, force))

  if (options.gitignore === false) {
    result.gitignore = "skipped"
  } else {
    const entries = gitignoreEntries(directory, stateDirAbs)
    if (entries.length === 0 && existsSync(directory)) {
      result.warnings.push("stateDir вне каталога проекта: записи для .gitignore не добавлены")
    }
    result.gitignore = updateGitignore(directory, entries)
  }

  if (tsconfigNeedsExclude(directory)) {
    result.hints.push(
      'В tsconfig.json не исключён каталог .kilo: если подключаете плагин через .kilo/plugin, добавьте ".kilo" в "exclude".',
    )
  }
  result.hints.push(
    `Заполните milestone (или phases), branch и prompt в ${configFile}, включите "active": true и выполните kilo-ralph doctor.`,
  )

  result.ok = result.errors.length === 0
  return result
}

export function describeInitFile(result: InitFileResult, directory: string): string {
  const rel = relative(directory, result.path) || result.path
  if (result.status === "created") return `✅ создан ${rel}`
  if (result.status === "overwritten") return `♻️ перезаписан ${rel}`
  return `⚠️ уже существует, пропущен ${rel} (используйте --force для перезаписи)`
}
