import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { stateDir, logFile } from "./state.js"
import type { Logger } from "./types.js"

export type { Logger } from "./types.js"

export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024
export const LOG_REDACTED = "[REDACTED]"

export type LoggerOptions = {
  directory: string
  stateDir?: string
  maxBytes?: number
  secrets?: string[]
  now?: () => Date
  writeLine?: (line: string) => void
  writeRaw?: (text: string) => void
}

const REDACTION_PATTERNS: Array<[RegExp, string]> = [
  [/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, LOG_REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, LOG_REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, LOG_REDACTED],
  [/\b(?:sk|pk)-[A-Za-z0-9_-]{16,}\b/g, LOG_REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, LOG_REDACTED],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, `$1${LOG_REDACTED}`],
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/g, `$1${LOG_REDACTED}@`],
  [
    /\b(password|passwd|token|secret|api[_-]?key)(\s*[:=]\s*)([^\s"',;]+)/gi,
    `$1$2${LOG_REDACTED}`,
  ],
]

export function secretsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const names = [
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_CHAT_ID",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "NPM_TOKEN",
  ]
  return names
    .map((name) => env[name])
    .filter((value): value is string => typeof value === "string" && value.length >= 4)
}

export function redactSecrets(text: string, secrets: string[] = []): string {
  let result = text
  for (const secret of secrets) {
    if (!secret) continue
    result = result.split(secret).join(LOG_REDACTED)
  }
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    result = result.replace(pattern, replacement)
  }
  return result
}

function trimLog(file: string, incomingBytes: number, maxBytes: number): void {
  if (maxBytes <= 0) return
  try {
    const size = statSync(file).size
    if (size + incomingBytes <= maxBytes) return
    const content = readFileSync(file)
    const keep = Math.max(0, maxBytes - incomingBytes)
    let slice = content.subarray(Math.max(0, content.length - keep))
    const newline = slice.indexOf(0x0a)
    if (newline >= 0 && newline < slice.length - 1) slice = slice.subarray(newline + 1)
    writeFileSync(file, slice)
  } catch {
    // file does not exist yet or cannot be trimmed
  }
}

export function createLogger(options: LoggerOptions): Logger {
  const now = options.now ?? (() => new Date())
  const dir = options.stateDir ?? stateDir(options.directory)
  const file = logFile(options.directory, dir)
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES
  const secrets = options.secrets ?? []

  function append(text: string): void {
    const safe = redactSecrets(text, secrets)
    const bounded =
      maxBytes > 0 && Buffer.byteLength(safe, "utf8") > maxBytes
        ? safe.slice(-Math.max(0, maxBytes))
        : safe
    try {
      mkdirSync(dir, { recursive: true })
      trimLog(file, Buffer.byteLength(bounded, "utf8"), maxBytes)
      appendFileSync(file, bounded)
    } catch {
      // logging is best-effort
    }
  }

  return {
    log(message: string): void {
      const safe = redactSecrets(message, secrets)
      append(`[${now().toISOString()}] ${safe}\n`)
      options.writeLine?.(safe)
    },
    raw(text: string): void {
      const safe = redactSecrets(text, secrets)
      append(safe)
      options.writeRaw?.(safe)
    },
  }
}
