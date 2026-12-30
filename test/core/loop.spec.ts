import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createLogger } from "../../src/core/logger"
import { createRuntime, type RuntimeOptions } from "../../src/core/loop"
import type { Git } from "../../src/core/git"
import type { GitHub } from "../../src/core/github"
import type { Kilo } from "../../src/core/kilo"
import type { Lock } from "../../src/core/lock"
import type { StateStore } from "../../src/core/state"
import type {
  Config,
  Notifier,
  NotifierEventName,
  NotifierPayload,
  State,
} from "../../src/core/types"

function withConfig(config: Config): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ralph-loop-"))
  mkdirSync(join(dir, ".agents"), { recursive: true })
  writeFileSync(join(dir, ".agents", "ralph.config.json"), JSON.stringify(config))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function baseState(overrides: Partial<State> = {}): State {
  return {
    version: 1,
    count: 0,
    phaseIndex: 0,
    fixAttempts: 0,
    fixPendingReview: false,
    telegramSent: [],
    ...overrides,
  }
}

function makeStateStore(initialState: State) {
  let current = JSON.parse(JSON.stringify(initialState)) as State
  const saved: State[] = []
  const store: StateStore = {
    file: "state.json",
    read: () => JSON.parse(JSON.stringify(current)) as State,
    save: (state) => {
      saved.push(JSON.parse(JSON.stringify(state)) as State)
      current = JSON.parse(JSON.stringify(state)) as State
    },
  }
  return { store, saved, current: () => current }
}

function makeNotifierFactory() {
  const notifies: Array<{ event: NotifierEventName; data: NotifierPayload }> = []
  const factory = (): Notifier => ({
    notify: async (event, data = {}) => {
      notifies.push({ event, data })
      return true
    },
  })
  return { notifies, factory }
}

function makeLockStub(options: { acquired?: boolean; pid?: number } = {}) {
  const events: string[] = []
  const lock: Lock = {
    acquire: () => {
      events.push("acquire")
      return options.acquired !== false
    },
    release: () => {
      events.push("release")
    },
    info: () => (options.pid === undefined ? null : { pid: options.pid }),
  }
  return { lock, events }
}

function makeGitStub(): Git {
  return {
    currentBranch: async () => "feat/mvp",
    status: async () => "",
    isDirty: async () => false,
    refExists: async () => true,
    checkout: async () => undefined,
    createBranch: async () => undefined,
    headSha: async () => "sha1",
    remoteHeadSha: async () => "sha1",
  }
}

function makeGitHubStub(overrides: Partial<GitHub> = {}): GitHub {
  return {
    resolveMilestone: async (raw) => ({ filter: raw, title: raw }),
    listIssues: async () => [],
    findPr: async () => null,
    prFeedback: async () => ({
      reviews: 0,
      comments: 0,
      total: 0,
      headOid: "",
      reviewEntries: [],
      commentEntries: [],
    }),
    prState: async () => "OPEN",
    ensureIssueClosed: async () => true,
    ...overrides,
  }
}

function makeKiloStub(): Kilo {
  return {
    resolveKilo: async () => "kilo",
    runKilo: async () => undefined,
  }
}

function makeRuntime(
  dir: string,
  overrides: Partial<RuntimeOptions> & { initialState?: State } = {},
) {
  const stateStore = overrides.stateStore ?? makeStateStore(overrides.initialState ?? baseState()).store
  const options: RuntimeOptions = {
    directory: dir,
    env: {},
    logger: createLogger({ directory: dir }),
    platform: "linux",
    homeDir: dir,
    pid: 123,
    now: () => new Date("2026-01-01T00:00:00Z"),
    execFile: async () => {
      throw new Error("execFile should not be called")
    },
    spawn: () => {
      throw new Error("spawn should not be called")
    },
    git: makeGitStub(),
    github: makeGitHubStub(),
    kilo: makeKiloStub(),
    stateStore,
    skipPreflight: true,
    ...overrides,
  }
  return createRuntime(options)
}

describe("runLoop", () => {
  it("returns inactive without acquiring lock when active=false", async () => {
    const temp = withConfig({ active: false, prompt: "p", milestone: "MVP" })
    try {
      const { lock, events } = makeLockStub()
      const { store, saved } = makeStateStore(baseState())
      const { notifies, factory } = makeNotifierFactory()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
      })

      await expect(runtime.runLoop({ resetProgress: true })).resolves.toEqual({
        status: "inactive",
      })
      expect(events).toEqual([])
      expect(notifies).toHaveLength(0)
      expect(saved).toHaveLength(0)
    } finally {
      temp.cleanup()
    }
  })

  it("returns locked with the owner pid without touching state", async () => {
    const temp = withConfig({ active: true, prompt: "p", milestone: "MVP" })
    try {
      const { lock, events } = makeLockStub({ acquired: false, pid: 777 })
      const { store, saved } = makeStateStore(baseState())
      const { notifies, factory } = makeNotifierFactory()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
      })

      await expect(runtime.runLoop({ resetProgress: true })).resolves.toEqual({
        status: "locked",
        pid: 777,
      })
      expect(events).toEqual(["acquire"])
      expect(notifies).toHaveLength(0)
      expect(saved).toHaveLength(0)
    } finally {
      temp.cleanup()
    }
  })

  it("resets progress but preserves telegramSent when resetProgress is true", async () => {
    const temp = withConfig({
      active: true,
      phases: [{ milestone: "MVP" }],
      prompt: "p",
      maxSteps: 1,
    })
    try {
      const { lock, events } = makeLockStub()
      const { store, saved } = makeStateStore(
        baseState({
          count: 4,
          phaseIndex: 2,
          fixAttempts: 2,
          fixPendingReview: true,
          telegramSent: ["done:1"],
        }),
      )
      const { notifies, factory } = makeNotifierFactory()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
        github: makeGitHubStub(),
      })

      await expect(runtime.runLoop({ resetProgress: true })).resolves.toEqual({
        status: "maxSteps",
      })

      expect(saved[0]).toEqual({
        version: 1,
        count: 0,
        phaseIndex: 0,
        fixAttempts: 0,
        fixPendingReview: false,
        telegramSent: ["done:1"],
      })
      expect(saved[saved.length - 1].phaseIndex).toBe(1)
      expect(saved[saved.length - 1].count).toBe(0)
      expect(events).toEqual(["acquire", "release"])
      expect(notifies[0]).toEqual({
        event: "start",
        data: {
          project: temp.dir.split(/[\\/]/).pop(),
          phase: 1,
          milestone: "MVP",
          branch: "",
        },
      })
      expect(notifies.some((entry) => entry.event === "phase")).toBe(true)
    } finally {
      temp.cleanup()
    }
  })

  it("resumes saved progress when resetProgress is false", async () => {
    const temp = withConfig({
      active: true,
      phases: [{ milestone: "MVP" }],
      prompt: "p",
    })
    try {
      const { lock, events } = makeLockStub()
      const { store, saved } = makeStateStore(
        baseState({
          count: 3,
          phaseIndex: 1,
          fixAttempts: 1,
          fixPendingReview: true,
          telegramSent: ["x"],
        }),
      )
      const { notifies, factory } = makeNotifierFactory()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
      })

      await expect(runtime.runLoop({ resetProgress: false })).resolves.toEqual({
        status: "done",
      })

      expect(saved).toHaveLength(0)
      expect(store.read()).toEqual({
        version: 1,
        count: 3,
        phaseIndex: 1,
        fixAttempts: 1,
        fixPendingReview: true,
        telegramSent: ["x"],
      })
      expect(events).toEqual(["acquire", "release"])
      expect(notifies.map((entry) => entry.event)).toEqual(["start", "done"])
    } finally {
      temp.cleanup()
    }
  })

  it("sends an error notification and releases the lock on failure", async () => {
    const temp = withConfig({
      active: true,
      phases: [{ milestone: "MVP" }],
      prompt: "p",
    })
    try {
      const { lock, events } = makeLockStub()
      const { store } = makeStateStore(baseState())
      const { notifies, factory } = makeNotifierFactory()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
        github: makeGitHubStub({
          resolveMilestone: async () => {
            throw new Error("boom")
          },
        }),
      })

      await expect(runtime.runLoop({ resetProgress: false })).rejects.toThrow("boom")
      expect(events).toEqual(["acquire", "release"])
      const errorNotify = notifies.find((entry) => entry.event === "error")
      expect(errorNotify?.data.reason).toBe("boom")
      expect(errorNotify?.data.phase).toBe(1)
    } finally {
      temp.cleanup()
    }
  })

  it("fails the loop with a clear error when preflight checks fail", async () => {
    const temp = withConfig({
      active: true,
      phases: [{ milestone: "MVP" }],
      prompt: "p",
    })
    try {
      const { lock, events } = makeLockStub()
      const { store } = makeStateStore(baseState())
      const { notifies, factory } = makeNotifierFactory()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
        skipPreflight: false,
        execFile: async (command, args) => {
          if (command === "gh" && args[0] === "auth") throw new Error("not logged in")
          return ""
        },
      })

      await expect(runtime.runLoop({ resetProgress: false })).rejects.toThrow(
        /Проверка окружения не пройдена/,
      )
      expect(events).toEqual(["acquire", "release"])
      expect(notifies.map((entry) => entry.event)).toEqual(["error"])
      expect(String(notifies[0].data.reason)).toContain("gh auth login")
    } finally {
      temp.cleanup()
    }
  })

  it("refuses to start on a dirty working tree when switchBranch is enabled", async () => {
    const temp = withConfig({
      active: true,
      phases: [{ milestone: "MVP" }],
      prompt: "p",
    })
    try {
      const { lock, events } = makeLockStub()
      const { store } = makeStateStore(baseState())
      const { factory } = makeNotifierFactory()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
        git: {
          ...makeGitStub(),
          status: async () => "M src/file.ts",
          isDirty: async () => true,
        },
      })

      await expect(runtime.runLoop({ resetProgress: false })).rejects.toThrow(
        /незакоммиченные изменения/,
      )
      expect(events).toEqual(["acquire", "release"])
    } finally {
      temp.cleanup()
    }
  })

  it("stops after one step with once and starts from an explicit phaseIndex", async () => {
    const temp = withConfig({
      active: true,
      phases: [{ milestone: "A" }, { milestone: "B" }, { milestone: "C" }],
      prompt: "p",
    })
    try {
      const { lock, events } = makeLockStub()
      const { store, saved } = makeStateStore(baseState({ phaseIndex: 2, count: 3 }))
      const { factory } = makeNotifierFactory()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
      })

      await expect(runtime.runLoop({ phaseIndex: 1, once: true })).resolves.toEqual({
        status: "once",
      })
      expect(saved[0].phaseIndex).toBe(1)
      expect(saved[0].count).toBe(0)
      expect(saved[saved.length - 1].phaseIndex).toBe(2)
      expect(events).toEqual(["acquire", "release"])
    } finally {
      temp.cleanup()
    }
  })

  it("releases the lock when the signal handler fires", async () => {
    const temp = withConfig({
      active: true,
      phases: [{ milestone: "MVP" }],
      prompt: "p",
    })
    try {
      const { lock, events } = makeLockStub()
      const { store } = makeStateStore(baseState())
      const { factory } = makeNotifierFactory()
      let signalHandler: ((signal: string) => void) | undefined
      const unregister = vi.fn()
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
        registerSignals: (handler) => {
          signalHandler = handler
          return unregister
        },
        github: makeGitHubStub({
          listIssues: async () => {
            signalHandler?.("SIGINT")
            throw new Error("stopped by signal")
          },
        }),
      })

      await expect(runtime.runLoop({ resetProgress: false })).rejects.toThrow(
        "stopped by signal",
      )
      expect(events).toEqual(["acquire", "release"])
      expect(unregister).toHaveBeenCalledTimes(1)
    } finally {
      temp.cleanup()
    }
  })

  it("stops when active becomes false during the loop", async () => {
    const temp = withConfig({
      active: true,
      phases: [{ milestone: "MVP" }],
      prompt: "p",
    })
    try {
      const { lock, events } = makeLockStub()
      const { store } = makeStateStore(baseState())
      const { notifies, factory } = makeNotifierFactory()
      let calls = 0
      const runtime = makeRuntime(temp.dir, {
        lock,
        stateStore: store,
        notifierFactory: factory,
        github: makeGitHubStub({
          listIssues: async () => {
            calls++
            writeFileSync(
              join(temp.dir, ".agents", "ralph.config.json"),
              JSON.stringify({ active: false }),
            )
            return []
          },
        }),
      })

      await expect(runtime.runLoop({ resetProgress: false })).resolves.toEqual({
        status: "stopped",
      })
      expect(calls).toBe(1)
      expect(notifies.some((entry) => entry.event === "phase")).toBe(true)
      expect(notifies.some((entry) => entry.event === "stop")).toBe(true)
      expect(events).toEqual(["acquire", "release"])
    } finally {
      temp.cleanup()
    }
  })
})
