import { describe, expect, it } from "vitest"
import { runStep, type LoopServices } from "../../src/core/loop"
import type { Feedback, GitHub, MilestoneRef } from "../../src/core/github"
import type { Git } from "../../src/core/git"
import type { Kilo, KiloRunOptions } from "../../src/core/kilo"
import type { StateStore } from "../../src/core/state"
import type {
  Config,
  Issue,
  Logger,
  Notifier,
  NotifierEventName,
  NotifierPayload,
  PrInfo,
  State,
} from "../../src/core/types"

const emptyFeedback = (): Feedback => ({
  reviews: 0,
  comments: 0,
  total: 0,
  headOid: "",
  reviewEntries: [],
  commentEntries: [],
})

const approveFeedback = (): Feedback => ({
  reviews: 1,
  comments: 0,
  total: 1,
  headOid: "abc123",
  reviewEntries: [
    {
      body: "RALPH_REVIEW_VERDICT: APPROVE",
      at: 1000,
      state: "COMMENTED",
      commit: null,
    },
  ],
  commentEntries: [],
})

function initial(overrides: Partial<State> = {}): State {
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

type HarnessOptions = {
  directory?: string
  branch?: string
  dirty?: string
  headSha?: string
  remoteHeadSha?: string
  milestone?: MilestoneRef
  issues?: Issue[]
  prOpen?: PrInfo | null
  prAll?: PrInfo | null
  feedbacks?: Feedback[]
  prState?: string
  closed?: boolean
  ensureIssueClosed?: GitHub["ensureIssueClosed"]
  runKilo?: Kilo["runKilo"]
  git?: Partial<Git>
}

function createHarness(options: HarnessOptions = {}) {
  const directory = options.directory ?? "/tmp/project"
  const logs: string[] = []
  const notifies: Array<{ event: NotifierEventName; data: NotifierPayload }> = []
  const saved: State[] = []
  const runCalls: Array<{
    prompt: string
    config: Config
    model?: string
    options?: KiloRunOptions
  }> = []

  const branch = options.branch ?? "feat/mvp"
  const head = options.headSha ?? "sha1"
  const feedbacks = options.feedbacks ?? []
  const prOpen = options.prOpen === undefined ? null : options.prOpen
  const prAll = options.prAll === undefined ? null : options.prAll
  let feedbackIndex = 0

  const git: Git = {
    currentBranch: async () => branch,
    status: async () => options.dirty ?? "",
    isDirty: async () => (options.dirty ?? "") !== "",
    refExists: async () => true,
    checkout: async () => undefined,
    createBranch: async () => undefined,
    headSha: async () => head,
    remoteHeadSha: async () => options.remoteHeadSha ?? head,
    ...options.git,
  }

  const github: GitHub = {
    resolveMilestone: async () => options.milestone ?? { filter: "MVP", title: "MVP" },
    listIssues: async () => options.issues ?? [],
    findPr: async (_branch, state) => (state === "open" ? prOpen : prAll),
    prFeedback: async () => {
      if (feedbacks.length === 0) return emptyFeedback()
      const feedback = feedbacks[Math.min(feedbackIndex, feedbacks.length - 1)]
      feedbackIndex++
      return feedback
    },
    prState: async () => options.prState ?? "OPEN",
    ensureIssueClosed:
      options.ensureIssueClosed ??
      (async () => options.closed ?? true),
  }

  const kilo: Kilo = {
    resolveKilo: async () => "kilo",
    runKilo: async (prompt, config, model, runOptions) => {
      runCalls.push({ prompt, config, model, options: runOptions })
      if (options.runKilo) await options.runKilo(prompt, config, model, runOptions)
    },
  }

  const stateStore: StateStore = {
    file: "/tmp/state.json",
    read: () => initial(),
    save: (state) => {
      saved.push(JSON.parse(JSON.stringify(state)) as State)
    },
  }

  const notifier: Notifier = {
    notify: async (event, data = {}) => {
      notifies.push({ event, data })
      return true
    },
  }

  const logger: Logger = {
    log: (message) => logs.push(message),
    raw: () => undefined,
  }

  const services: LoopServices = {
    directory,
    logger,
    git,
    github,
    kilo,
    stateStore,
    notifier,
  }

  return { services, logs, notifies, saved, runCalls }
}

describe("runStep", () => {
  it("runs kilo for the next issue, closes it, saves count and notifies", async () => {
    const harness = createHarness({
      issues: [
        { number: 5, title: "Add webhooks", url: "https://x/issues/5" },
        { number: 8, title: "Next", url: "https://x/issues/8" },
      ],
      closed: true,
    })
    const config: Config = {
      active: true,
      prompt: "Work on #{issue} {title} in {milestone} on {branch}",
      model: "model-main",
      milestone: "MVP",
      branch: "feat/mvp",
    }
    const state = initial()
    const context: { issue?: number; pr?: number } = {}

    await expect(runStep(harness.services, config, state, context)).resolves.toBe("next")

    expect(harness.runCalls).toHaveLength(1)
    expect(harness.runCalls[0].prompt).toBe(
      "Work on #5 Add webhooks in MVP on feat/mvp",
    )
    expect(harness.runCalls[0].model).toBe("model-main")
    expect(harness.runCalls[0].options).toBeUndefined()
    expect(harness.runCalls[0].config).toBe(config)

    expect(state.count).toBe(1)
    expect(harness.saved).toEqual([{ ...state, count: 1 }])
    expect(context).toEqual({ issue: 5, pr: undefined })
    expect(harness.notifies).toEqual([
      {
        event: "issue",
        data: {
          project: "project",
          phase: 1,
          number: 5,
          title: "Add webhooks",
          url: "https://x/issues/5",
          remaining: 1,
        },
      },
    ])
    expect(harness.logs).toContain(
      "🔄 Фаза 1 — Итерация 1/10 — Issue #5: Add webhooks",
    )
  })

  it("skips pending issues and selects the next remaining issue", async () => {
    const issues = [
      { number: 5, title: "Five", url: "https://x/issues/5" },
      { number: 8, title: "Eight", url: "https://x/issues/8" },
      { number: 12, title: "Twelve", url: "https://x/issues/12" },
    ]
    const harness = createHarness({ issues, closed: true })
    const config: Config = { prompt: "Work on {issue}", milestone: "MVP" }
    const state = initial({
      pendingIssues: [issues[0], issues[1]],
    })
    const context: { issue?: number; pr?: number } = {}

    await expect(runStep(harness.services, config, state, context)).resolves.toBe("next")
    expect(harness.runCalls).toHaveLength(1)
    expect(harness.runCalls[0].prompt).toBe("Work on 12")
    expect(context.issue).toBe(12)
    expect(state.count).toBe(1)
  })

  it("prefers the first issue returned when the list has several", async () => {
    const harness = createHarness({
      issues: [
        { number: 1, title: "First", url: "https://x/issues/1" },
        { number: 2, title: "Second", url: "https://x/issues/2" },
      ],
    })
    const config: Config = { prompt: "Work on {issue} {title}", milestone: "MVP" }

    await expect(runStep(harness.services, config, initial(), {})).resolves.toBe("next")
    expect(harness.runCalls[0].prompt).toBe("Work on 1 First")
  })

  it("passes runTimeoutMs to the issue kilo run", async () => {
    const harness = createHarness({
      issues: [{ number: 5, title: "Add webhooks", url: "https://x/issues/5" }],
      closed: true,
    })
    const config: Config = {
      active: true,
      prompt: "do {issue}",
      milestone: "MVP",
      runTimeoutMs: 12345,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(harness.runCalls[0].options).toEqual({ timeoutMs: 12345 })
  })

  it("does not notify when the issue was not closed", async () => {
    const harness = createHarness({
      issues: [{ number: 5, title: "Add webhooks", url: "https://x/issues/5" }],
      closed: false,
    })
    const config: Config = {
      prompt: "do {issue}",
      milestone: "MVP",
      closeIssues: false,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(harness.notifies).toHaveLength(0)
    expect(state.count).toBe(1)
  })

  it("throws when prompt is missing without spending an iteration", async () => {
    const harness = createHarness({
      issues: [{ number: 5, title: "Add webhooks", url: "https://x/issues/5" }],
    })
    const state = initial()

    await expect(
      runStep(harness.services, { milestone: "MVP" }, state, {}),
    ).rejects.toThrow("prompt не задан в ralph.config.json")
    expect(state.count).toBe(0)
    expect(harness.saved).toHaveLength(0)
    expect(harness.runCalls).toHaveLength(0)
  })

  it("stops at maxIterations and resets the counter", async () => {
    const harness = createHarness()
    const config: Config = { maxIterations: 2, prompt: "p", milestone: "MVP" }
    const state = initial({ count: 2 })

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("limit")

    expect(state.count).toBe(0)
    expect(harness.saved).toEqual([{ ...state, count: 0 }])
    expect(harness.notifies).toEqual([
      { event: "limit", data: { project: "project", phase: 1, limit: 2 } },
    ])
    expect(harness.logs).toContain("⛔ Лимит итераций (2) достигнут.")
    expect(harness.runCalls).toHaveLength(0)
  })

  it("reports done when all phases are finished", async () => {
    const harness = createHarness()
    const state = initial({ phaseIndex: 1 })

    await expect(
      runStep(harness.services, { phases: [] }, state, {}),
    ).resolves.toBe("done")

    expect(harness.logs).toContain("🎉 Все фазы завершены.")
    expect(harness.notifies).toEqual([
      { event: "done", data: { project: "project", phase: 1 } },
    ])
    expect(harness.saved).toHaveLength(0)
  })

  it("finishes a phase with an existing PR and review APPROVE", async () => {
    const harness = createHarness({
      issues: [],
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      feedbacks: [approveFeedback()],
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp" }],
      fixEnabled: false,
      finalizeEnabled: false,
    }
    const state = initial({ count: 2, fixAttempts: 1, fixPendingReview: true })

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")

    expect(harness.runCalls).toHaveLength(0)
    expect(harness.notifies).toEqual([
      {
        event: "phase",
        data: { project: "project", phase: 1, milestone: "MVP" },
      },
    ])
    expect(state).toEqual({
      version: 1,
      count: 0,
      phaseIndex: 1,
      fixAttempts: 0,
      fixPendingReview: false,
      telegramSent: [],
    })
    expect(harness.saved[harness.saved.length - 1]).toEqual(state)
    expect(harness.logs).toContain("ℹ️ PR уже существует: #9 https://x/pull/9")
    expect(harness.logs).toContain("✅ Фаза 1 завершена.")
  })

  it("runs finalize with fixEnabled false and completes the phase after merge", async () => {
    const harness = createHarness({
      issues: [],
      branch: "main",
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      feedbacks: [approveFeedback()],
      prState: "MERGED",
      dirty: "",
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: true }],
      fixEnabled: false,
      switchBranch: false,
      finalizeModel: "final-model",
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")

    expect(harness.runCalls).toHaveLength(1)
    const call = harness.runCalls[0]
    expect(call.prompt).toContain("В PR #9")
    expect(call.model).toBe("final-model")
    expect(call.options).toEqual({
      json: true,
      detectLoop: true,
      timeoutMs: 30 * 60 * 1000,
    })
    expect(harness.logs).toContain("✅ PR #9 смержен, локальный main обновлён.")
    expect(state.phaseIndex).toBe(1)
    expect(state.count).toBe(0)
    expect(harness.notifies).toEqual([
      { event: "phase", data: { project: "project", phase: 1, milestone: "MVP" } },
    ])
  })

  it("propagates kilo errors without closing the issue or spending an iteration", async () => {
    const harness = createHarness({
      issues: [{ number: 5, title: "Add webhooks", url: "https://x/issues/5" }],
      runKilo: async () => {
        throw new Error("kilo run exited with 1")
      },
    })
    const config: Config = {
      prompt: "do {issue}",
      milestone: "MVP",
      branch: "feat/mvp",
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).rejects.toThrow(
      "kilo run exited with 1",
    )
    expect(state.count).toBe(0)
    expect(harness.saved).toHaveLength(0)
    expect(harness.notifies).toHaveLength(0)
  })

  it("fails without spending an iteration when the issue session switches branches", async () => {
    let branchCalls = 0
    const harness = createHarness({
      issues: [{ number: 5, title: "Add webhooks", url: "https://x/issues/5" }],
      git: {
        currentBranch: async () => {
          branchCalls++
          return branchCalls === 1 ? "feat/mvp" : "main"
        },
      },
    })
    const config: Config = {
      prompt: "do {issue}",
      milestone: "MVP",
      branch: "feat/mvp",
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).rejects.toThrow(
      "сессия по issue #5 переключила ветку: ожидалась feat/mvp, текущая main",
    )
    expect(state.count).toBe(0)
    expect(harness.saved).toHaveLength(0)
    expect(harness.notifies).toHaveLength(0)
  })

  it("skips the branch check when switchBranch is false", async () => {
    let branchCalls = 0
    const harness = createHarness({
      issues: [{ number: 5, title: "Add webhooks", url: "https://x/issues/5" }],
      git: {
        currentBranch: async () => {
          branchCalls++
          return branchCalls === 1 ? "feat/mvp" : "main"
        },
      },
    })
    const config: Config = {
      prompt: "do {issue}",
      milestone: "MVP",
      branch: "feat/mvp",
      switchBranch: false,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(state.count).toBe(1)
  })

  it("defers issue closure until the PR is merged with closeMode after-merge", async () => {
    const issue = { number: 5, title: "Add webhooks", url: "https://x/issues/5" }
    let issueCalls = 0
    const closedNumbers: number[] = []
    const harness = createHarness({
      issues: [issue],
      branch: "main",
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      feedbacks: [approveFeedback()],
      prState: "MERGED",
      ensureIssueClosed: async (target, _phase, close) => {
        if (target.number !== 5) return false
        if (!close) return false
        closedNumbers.push(target.number)
        return true
      },
    })
    harness.services.github.listIssues = async () => {
      issueCalls++
      return issueCalls === 1 ? [issue] : []
    }
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", fixEnabled: false, finalizeEnabled: true }],
      prompt: "do {issue}",
      closeMode: "after-merge",
      switchBranch: false,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(state.count).toBe(1)
    expect(state.pendingIssues).toEqual([issue])
    expect(closedNumbers).toEqual([])
    expect(harness.notifies).toHaveLength(0)
    expect(harness.logs).toContain(
      "⏳ Issue #5 будет закрыта после мержа PR (closeMode: after-merge)",
    )

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(closedNumbers).toEqual([5])
    expect(state.pendingIssues).toBeUndefined()
    expect(state.phaseIndex).toBe(1)
    expect(harness.notifies.map((entry) => entry.event)).toEqual(["issue", "phase"])
  })
})
