import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createLock } from "../../src/core/lock"

function tempLock(): { dir: string; file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ralph-lock-"))
  return {
    dir,
    file: join(dir, ".agents", "ralph.lock"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe("lock", () => {
  it("acquires a free lock and writes pid and startedAt", () => {
    const temp = tempLock()
    try {
      const alive = new Set<number>()
      const lock = createLock({
        file: temp.file,
        pid: 100,
        now: () => new Date("2026-01-02T03:04:05Z"),
        isProcessAlive: (pid) => alive.has(pid),
      })

      expect(lock.info()).toBeNull()
      expect(lock.acquire()).toBe(true)
      expect(JSON.parse(readFileSync(temp.file, "utf8"))).toEqual({
        pid: 100,
        startedAt: "2026-01-02T03:04:05.000Z",
      })
      expect(lock.info()).toEqual({ pid: 100, startedAt: "2026-01-02T03:04:05.000Z" })
    } finally {
      temp.cleanup()
    }
  })

  it("refuses to acquire while the lock owner is alive", () => {
    const temp = tempLock()
    try {
      const alive = new Set<number>()
      const first = createLock({
        file: temp.file,
        pid: 100,
        now: () => new Date("2026-01-02T03:04:05Z"),
        isProcessAlive: (pid) => alive.has(pid),
      })
      expect(first.acquire()).toBe(true)
      alive.add(100)

      const second = createLock({
        file: temp.file,
        pid: 200,
        now: () => new Date("2026-01-03T03:04:05Z"),
        isProcessAlive: (pid) => alive.has(pid),
      })
      expect(second.acquire()).toBe(false)
      expect(second.info()?.pid).toBe(100)
      expect(JSON.parse(readFileSync(temp.file, "utf8")).pid).toBe(100)
    } finally {
      temp.cleanup()
    }
  })

  it("treats a lock with a dead pid as stale and overwrites it", () => {
    const temp = tempLock()
    try {
      const alive = new Set<number>()
      const first = createLock({
        file: temp.file,
        pid: 100,
        now: () => new Date("2026-01-02T03:04:05Z"),
        isProcessAlive: (pid) => alive.has(pid),
      })
      expect(first.acquire()).toBe(true)

      const second = createLock({
        file: temp.file,
        pid: 200,
        now: () => new Date("2026-01-03T03:04:05Z"),
        isProcessAlive: (pid) => alive.has(pid),
      })
      expect(second.acquire()).toBe(true)
      expect(second.info()).toEqual({ pid: 200, startedAt: "2026-01-03T03:04:05.000Z" })
    } finally {
      temp.cleanup()
    }
  })

  it("writes hostname and treats an expired TTL as stale", () => {
    const temp = tempLock()
    try {
      const first = createLock({
        file: temp.file,
        pid: 100,
        hostname: "host-a",
        ttlMs: 60_000,
        now: () => new Date("2026-01-02T03:04:05Z"),
        isProcessAlive: () => true,
      })
      expect(first.acquire()).toBe(true)
      expect(JSON.parse(readFileSync(temp.file, "utf8"))).toMatchObject({
        pid: 100,
        hostname: "host-a",
        startedAt: "2026-01-02T03:04:05.000Z",
      })
      expect(first.info()).toMatchObject({ pid: 100, hostname: "host-a" })

      const beforeTtl = createLock({
        file: temp.file,
        pid: 200,
        hostname: "host-a",
        ttlMs: 60_000,
        now: () => new Date("2026-01-02T03:04:30Z"),
        isProcessAlive: () => true,
      })
      expect(beforeTtl.acquire()).toBe(false)

      const afterTtl = createLock({
        file: temp.file,
        pid: 200,
        hostname: "host-a",
        ttlMs: 60_000,
        now: () => new Date("2026-01-02T03:06:00Z"),
        isProcessAlive: () => true,
      })
      expect(afterTtl.acquire()).toBe(true)
      expect(afterTtl.info()?.pid).toBe(200)
    } finally {
      temp.cleanup()
    }
  })

  it("keeps a lock from another hostname until it expires", () => {
    const temp = tempLock()
    try {
      mkdirSync(join(temp.dir, ".agents"), { recursive: true })
      writeFileSync(
        temp.file,
        JSON.stringify({ pid: 100, hostname: "host-a", startedAt: "2026-01-02T03:04:05Z" }),
      )
      const alive = createLock({
        file: temp.file,
        pid: 200,
        hostname: "host-b",
        ttlMs: 60_000,
        now: () => new Date("2026-01-02T03:04:30Z"),
        isProcessAlive: () => false,
      })
      expect(alive.acquire()).toBe(false)

      const expired = createLock({
        file: temp.file,
        pid: 200,
        hostname: "host-b",
        ttlMs: 60_000,
        now: () => new Date("2026-01-02T03:06:00Z"),
        isProcessAlive: () => false,
      })
      expect(expired.acquire()).toBe(true)
    } finally {
      temp.cleanup()
    }
  })

  it("releases only a lock owned by its own pid", () => {
    const temp = tempLock()
    try {
      mkdirSync(join(temp.dir, ".agents"), { recursive: true })
      writeFileSync(temp.file, JSON.stringify({ pid: 777, startedAt: "2026-01-01T00:00:00Z" }))
      const lock = createLock({
        file: temp.file,
        pid: 100,
        isProcessAlive: () => true,
      })

      lock.release()
      expect(existsSync(temp.file)).toBe(true)
      expect(lock.info()?.pid).toBe(777)

      const owner = createLock({ file: temp.file, pid: 777, isProcessAlive: () => true })
      owner.release()
      expect(existsSync(temp.file)).toBe(false)
      expect(owner.info()).toBeNull()
    } finally {
      temp.cleanup()
    }
  })
})
