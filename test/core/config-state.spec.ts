import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { findConfigFile, readConfig, readConfigFile } from "../../src/core/config"
import { createStateStore, stateDir } from "../../src/core/state"
import type { State } from "../../src/core/types"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ralph-core-"))
}

describe("config lookup", () => {
  it("prefers .agents over .claude and reads the project config", () => {
    const dir = tempDir()
    try {
      mkdirSync(join(dir, ".agents"), { recursive: true })
      mkdirSync(join(dir, ".claude"), { recursive: true })
      writeFileSync(join(dir, ".agents", "ralph.config.json"), JSON.stringify({ milestone: "agents" }))
      writeFileSync(join(dir, ".claude", "ralph.config.json"), JSON.stringify({ milestone: "claude" }))

      const file = findConfigFile(dir, {})
      expect(file).toBe(join(dir, ".agents", "ralph.config.json"))
      expect(readConfig(dir, {})?.milestone).toBe("agents")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("falls back to .claude when .agents config is missing", () => {
    const dir = tempDir()
    try {
      mkdirSync(join(dir, ".claude"), { recursive: true })
      writeFileSync(join(dir, ".claude", "ralph.config.json"), JSON.stringify({ milestone: "legacy" }))

      expect(readConfig(dir, {})?.milestone).toBe("legacy")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns null when no config exists", () => {
    const dir = tempDir()
    try {
      expect(findConfigFile(dir, {})).toBeNull()
      expect(readConfig(dir, {})).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("resolves a relative KILO_RALPH_CONFIG against the project directory", () => {
    const dir = tempDir()
    try {
      mkdirSync(join(dir, "configs"), { recursive: true })
      writeFileSync(join(dir, "configs", "alt.json"), JSON.stringify({ milestone: "alt" }))
      const env = { KILO_RALPH_CONFIG: "configs/alt.json" }

      expect(findConfigFile(dir, env)).toBe(resolve(dir, "configs/alt.json"))
      expect(readConfig(dir, env)?.milestone).toBe("alt")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps an absolute KILO_RALPH_CONFIG unchanged", () => {
    const dir = tempDir()
    try {
      const file = join(dir, "absolute.json")
      writeFileSync(file, JSON.stringify({ milestone: "absolute" }))
      const env = { KILO_RALPH_CONFIG: file }

      expect(findConfigFile(dir, env)).toBe(file)
      expect(readConfig(dir, env)?.milestone).toBe("absolute")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads config with a UTF-8 BOM", () => {
    const dir = tempDir()
    try {
      mkdirSync(join(dir, ".agents"), { recursive: true })
      writeFileSync(
        join(dir, ".agents", "ralph.config.json"),
        `\uFEFF${JSON.stringify({ active: true, milestone: "MVP" })}`,
      )

      const config = readConfig(dir, {})
      expect(config).toEqual({ active: true, milestone: "MVP" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns null for invalid or non-object config and never throws", () => {
    const dir = tempDir()
    try {
      mkdirSync(join(dir, ".agents"), { recursive: true })
      const file = join(dir, ".agents", "ralph.config.json")
      writeFileSync(file, "{not json")
      expect(readConfigFile(file)).toBeNull()
      expect(readConfig(dir, {})).toBeNull()

      writeFileSync(file, "[]")
      expect(readConfig(dir, {})).toBeNull()
      writeFileSync(file, "null")
      expect(readConfig(dir, {})).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("state store", () => {
  it("returns defaults for a missing or invalid state file", () => {
    const dir = tempDir()
    try {
      const store = createStateStore(dir)
      expect(store.file).toBe(join(dir, ".agents", "ralph.iterations.json"))
      expect(store.read()).toEqual({
        count: 0,
        phaseIndex: 0,
        fixAttempts: 0,
        fixPendingReview: false,
        telegramSent: [],
      })

      mkdirSync(stateDir(dir), { recursive: true })
      writeFileSync(store.file, "{broken")
      expect(store.read().count).toBe(0)
      writeFileSync(store.file, "null")
      expect(store.read()).toEqual({
        count: 0,
        phaseIndex: 0,
        fixAttempts: 0,
        fixPendingReview: false,
        telegramSent: [],
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("normalizes invalid fields on read", () => {
    const dir = tempDir()
    try {
      const store = createStateStore(dir)
      mkdirSync(stateDir(dir), { recursive: true })
      writeFileSync(
        store.file,
        JSON.stringify({
          count: "x",
          phaseIndex: 1.5,
          fixAttempts: -2,
          fixPendingReview: "yes",
          telegramSent: [1, "done:1", null, "error:1"],
        }),
      )

      expect(store.read()).toEqual({
        count: 0,
        phaseIndex: 0,
        fixAttempts: 0,
        fixPendingReview: false,
        telegramSent: ["done:1", "error:1"],
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("saves atomically and leaves no temp files", () => {
    const dir = tempDir()
    try {
      const store = createStateStore(dir)
      const state: State = {
        count: 2,
        phaseIndex: 1,
        fixAttempts: 1,
        fixPendingReview: true,
        telegramSent: ["phase:1:MVP"],
      }
      store.save(state)

      expect(JSON.parse(readFileSync(store.file, "utf8"))).toEqual(state)
      expect(readdirSync(stateDir(dir))).toEqual(["ralph.iterations.json"])
      expect(store.read()).toEqual(state)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
