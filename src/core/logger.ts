import { appendFileSync, mkdirSync } from "node:fs"
import { stateDir, logFile } from "./state.js"
import type { Logger } from "./types.js"

export type { Logger } from "./types.js"

export type LoggerOptions = {
  directory: string
  stateDir?: string
  now?: () => Date
  writeLine?: (line: string) => void
  writeRaw?: (text: string) => void
}

export function createLogger(options: LoggerOptions): Logger {
  const now = options.now ?? (() => new Date())
  const dir = options.stateDir ?? stateDir(options.directory)
  const file = logFile(options.directory, dir)

  function append(text: string): void {
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(file, text)
    } catch {
      // logging is best-effort
    }
  }

  return {
    log(message: string): void {
      append(`[${now().toISOString()}] ${message}\n`)
      options.writeLine?.(message)
    },
    raw(text: string): void {
      append(text)
      options.writeRaw?.(text)
    },
  }
}
