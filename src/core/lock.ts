import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export type LockInfo = {
  pid: number
  hostname?: string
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
  hostname?: string
  ttlMs?: number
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

function startedAtMs(startedAt: unknown): number | null {
  if (typeof startedAt !== "string") return null
  const parsed = Date.parse(startedAt)
  return Number.isNaN(parsed) ? null : parsed
}

export function createLock(options: LockOptions): Lock {
  const now = options.now ?? (() => new Date())
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive
  const ttlMs = options.ttlMs ?? Number.POSITIVE_INFINITY

  function isStale(lock: Partial<LockInfo>): boolean {
    if (typeof lock.pid !== "number") return true
    const started = startedAtMs(lock.startedAt)
    if (started !== null && Number.isFinite(ttlMs) && now().getTime() - started > ttlMs) {
      return true
    }
    const lockHost = typeof lock.hostname === "string" ? lock.hostname : null
    const ownHost = options.hostname ?? null
    const differentHost = lockHost !== null && ownHost !== null && lockHost !== ownHost
    if (differentHost) return false
    return !isProcessAlive(lock.pid)
  }

  return {
    acquire(): boolean {
      const lock = readLock(options.file)
      if (lock && !isStale(lock)) return false
      mkdirSync(dirname(options.file), { recursive: true })
      const info: LockInfo = { pid: options.pid, startedAt: now().toISOString() }
      if (options.hostname) info.hostname = options.hostname
      writeFileSync(options.file, JSON.stringify(info))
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
        ...(typeof lock.hostname === "string" ? { hostname: lock.hostname } : {}),
        startedAt: typeof lock.startedAt === "string" ? lock.startedAt : undefined,
      }
    },
  }
}
