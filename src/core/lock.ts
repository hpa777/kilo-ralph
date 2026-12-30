import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export type LockInfo = {
  pid: number
  startedAt?: string
}

export type Lock = {
  acquire: () => boolean
  release: () => void
  info: () => LockInfo | null
}

export type LockOptions = {
  file: string
  pid: number
  now?: () => Date
  isProcessAlive?: (pid: number) => boolean
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function readLock(file: string): Partial<LockInfo> | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Partial<LockInfo>)
      : null
  } catch {
    return null
  }
}

export function createLock(options: LockOptions): Lock {
  const now = options.now ?? (() => new Date())
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive

  return {
    acquire(): boolean {
      const lock = readLock(options.file)
      if (lock && typeof lock.pid === "number" && isProcessAlive(lock.pid)) return false
      mkdirSync(dirname(options.file), { recursive: true })
      writeFileSync(
        options.file,
        JSON.stringify({ pid: options.pid, startedAt: now().toISOString() }),
      )
      return true
    },
    release(): void {
      const lock = readLock(options.file)
      if (lock && lock.pid === options.pid) {
        try {
          unlinkSync(options.file)
        } catch {
          // lock already gone
        }
      }
    },
    info(): LockInfo | null {
      const lock = readLock(options.file)
      if (!lock || typeof lock.pid !== "number") return null
      return {
        pid: lock.pid,
        startedAt: typeof lock.startedAt === "string" ? lock.startedAt : undefined,
      }
    },
  }
}
