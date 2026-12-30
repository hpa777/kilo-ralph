import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  findConfigFile,
  globalDefaultsFile,
  loadConfig,
  readConfig,
  readConfigFile,
  validateConfig,
} from "../../src/core/config"
import {
  createStateStore,
  normalizeState,
  resolveStateDir,
  stateDir,
} from "../../src/core/state"
import { createLogger } from "../../src/core/logger"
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
        version: 1,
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
        version: 1,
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
        version: 1,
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
        version: 1,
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

  it("migrates unversioned legacy state and keeps the schema version", () => {
    expect(
      normalizeState({
        count: 2,
        phaseIndex: 1,
        fixAttempts: 0,
        fixPendingReview: false,
        telegramSent: ["done:1"],
      }),
    ).toEqual({
      version: 1,
      count: 2,
      phaseIndex: 1,
      fixAttempts: 0,
      fixPendingReview: false,
      telegramSent: ["done:1"],
    })
    expect(normalizeState({ version: 0, count: 1 }).version).toBe(1)
  })

  it("normalizes optional pendingIssues for closeMode after-merge", () => {
    const state = normalizeState({
      version: 1,
      pendingIssues: [
        { number: 5, title: "Five", url: "https://x/5" },
        { number: 5, title: "duplicate", url: "" },
        { number: "bad" },
        null,
      ],
    })
    expect(state.pendingIssues).toEqual([
      { number: 5, title: "Five", url: "https://x/5" },
    ])
    expect("pendingIssues" in normalizeState({ version: 1 })).toBe(false)
  })

  it("honors a custom stateDir for state files", () => {
    const dir = tempDir()
    try {
      const config = { stateDir: "var/ralph-state" }
      expect(resolveStateDir(dir, config)).toBe(resolve(dir, "var/ralph-state"))
      expect(resolveStateDir(dir, {})).toBe(join(dir, ".agents"))
      expect(resolveStateDir(dir, { stateDir: "/abs/state" })).toBe("/abs/state")

      const store = createStateStore(dir, config)
      expect(store.file).toBe(join(resolve(dir, "var/ralph-state"), "ralph.iterations.json"))
      store.save({ ...store.read(), count: 3 })
      expect(JSON.parse(readFileSync(store.file, "utf8")).count).toBe(3)

      const logger = createLogger({ directory: dir, stateDir: resolveStateDir(dir, config) })
      logger.log("custom state dir")
      expect(readFileSync(join(resolve(dir, "var/ralph-state"), "ralph.log"), "utf8")).toContain(
        "custom state dir",
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("config cascade and validation", () => {
  it("uses global defaults only when a project config is missing", () => {
    const dir = tempDir()
    const home = tempDir()
    try {
      const defaultsFile = globalDefaultsFile(home)
      mkdirSync(join(defaultsFile, ".."), { recursive: true })
      writeFileSync(
        defaultsFile,
        JSON.stringify({
          active: true,
          prompt: "danger",
          milestone: "MVP",
          branch: "feat/x",
          phases: [{ milestone: "MVP" }],
          baseBranch: "develop",
          maxIterations: 7,
        }),
      )

      expect(findConfigFile(dir, {}, home)).toBe(defaultsFile)
      const loaded = loadConfig(dir, {}, { homeDir: home })
      expect(loaded.status).toBe("ok")
      if (loaded.status !== "ok") return
      expect(loaded.config).toEqual({ baseBranch: "develop", maxIterations: 7 })
      expect(loaded.config).not.toHaveProperty("active")
      expect(loaded.config).not.toHaveProperty("prompt")
      expect(loaded.config).not.toHaveProperty("milestone")
      expect(loaded.config).not.toHaveProperty("branch")
      expect(loaded.config).not.toHaveProperty("phases")
      expect(loaded.defaultsMerged).toBe(false)
      expect(readConfig(dir, {}, home)).toEqual({ baseBranch: "develop", maxIterations: 7 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("merges global defaults under the project config", () => {
    const dir = tempDir()
    const home = tempDir()
    try {
      const defaultsFile = globalDefaultsFile(home)
      mkdirSync(join(defaultsFile, ".."), { recursive: true })
      writeFileSync(
        defaultsFile,
        JSON.stringify({
          active: true,
          prompt: "danger",
          baseBranch: "develop",
          maxIterations: 7,
          stateDir: "custom-state",
        }),
      )
      mkdirSync(join(dir, ".agents"), { recursive: true })
      writeFileSync(
        join(dir, ".agents", "ralph.config.json"),
        JSON.stringify({ active: false, milestone: "MVP", maxIterations: 3, prompt: "do it" }),
      )

      const loaded = loadConfig(dir, {}, { homeDir: home })
      expect(loaded.status).toBe("ok")
      if (loaded.status !== "ok") return
      expect(loaded.defaultsMerged).toBe(true)
      expect(loaded.file).toBe(join(dir, ".agents", "ralph.config.json"))
      expect(loaded.config).toEqual({
        active: false,
        milestone: "MVP",
        maxIterations: 3,
        prompt: "do it",
        baseBranch: "develop",
        stateDir: "custom-state",
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("warns about unknown keys but accepts valid config", () => {
    const result = validateConfig({
      active: true,
      baseBranch: "main",
      typoKey: 1,
      phases: [
        { milestone: "MVP", branch: "feat/mvp", extra: true },
      ],
    })
    expect(result.config.active).toBe(true)
    expect(result.warnings).toEqual([
      'неизвестный ключ конфига: "typoKey"',
      'неизвестный ключ фазы "phases[0].extra"',
    ])
  })

  it("warns when autoApprove is enabled and validates phase 4 keys", () => {
    const result = validateConfig({
      autoApprove: true,
      closeMode: "after-merge",
      lockTtlMinutes: 60,
      runTimeoutMs: 120000,
    })
    expect(result.config.closeMode).toBe("after-merge")
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('"autoApprove": true')

    const disabled = validateConfig({ autoApprove: false })
    expect(disabled.warnings).toEqual([])

    expect(() => validateConfig({ closeMode: "never" })).toThrow(/closeMode/)
    expect(() => validateConfig({ lockTtlMinutes: 0 })).toThrow(/lockTtlMinutes/)
    expect(() => validateConfig({ runTimeoutMs: "fast" })).toThrow(/runTimeoutMs/)
  })

  it("reports human-readable validation errors", () => {
    const dir = tempDir()
    try {
      const defaultsFile = join(dir, ".agents", "ralph.config.json")
      mkdirSync(join(dir, ".agents"), { recursive: true })
      writeFileSync(
        defaultsFile,
        JSON.stringify({
          configVersion: 99,
          active: "yes",
          maxIterations: 0,
          telegramEvents: [1],
          phases: [{ branch: "feat/x" }, "bad"],
        }),
      )

      const loaded = loadConfig(dir, {})
      expect(loaded.status).toBe("invalid")
      if (loaded.status !== "invalid") return
      const text = loaded.errors.join("\n")
      expect(text).toContain('"configVersion": версия 99 не поддерживается')
      expect(text).toContain('"active": ожидается boolean, получено строка')
      expect(text).toContain('"maxIterations": ожидается положительное целое число')
      expect(text).toContain('"telegramEvents": ожидается массив строк')
      expect(text).toContain('"phases[0].milestone": обязательное поле')
      expect(text).toContain('"phases[1]": ожидается объект фазы')
      expect(readConfig(dir, {})).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports unreadable global defaults as a warning, not a fatal error", () => {
    const dir = tempDir()
    const home = tempDir()
    try {
      const defaultsFile = globalDefaultsFile(home)
      mkdirSync(join(defaultsFile, ".."), { recursive: true })
      writeFileSync(defaultsFile, "{broken")
      mkdirSync(join(dir, ".agents"), { recursive: true })
      writeFileSync(
        join(dir, ".agents", "ralph.config.json"),
        JSON.stringify({ milestone: "MVP" }),
      )

      const loaded = loadConfig(dir, {}, { homeDir: home })
      expect(loaded.status).toBe("ok")
      if (loaded.status !== "ok") return
      expect(loaded.config.milestone).toBe("MVP")
      expect(loaded.warnings.join("\n")).toContain("глобальные defaults не прочитаны")
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })
})
