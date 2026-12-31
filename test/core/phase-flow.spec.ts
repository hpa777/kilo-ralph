import { describe, expect, it } from "vitest"
import type { Feedback, FeedbackEntry } from "../../src/core/github"
import type { GitHub, MilestoneRef } from "../../src/core/github"
import type { Git } from "../../src/core/git"
import type { Kilo, KiloRunOptions } from "../../src/core/kilo"
import { runStep, type LoopServices } from "../../src/core/loop"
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

function reviewEntry(
  body: string,
  at: number,
  state = "COMMENTED",
  commit: string | null = null,
): FeedbackEntry {
  return { body, at, state, commit }
}

function feedbackOf(
  reviewEntries: FeedbackEntry[],
  headOid = "abc123",
  commentEntries: FeedbackEntry[] = [],
): Feedback {
  return {
    reviews: reviewEntries.length,
    comments: commentEntries.length,
    total: reviewEntries.length + commentEntries.length,
    headOid,
    reviewEntries,
    commentEntries,
  }
}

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
  milestone?: MilestoneRef
  issues?: Issue[]
  git?: Partial<Git>
  prOpen?: PrInfo | null
  getPrOpen?: () => PrInfo | null
  prAll?: PrInfo | null
  feedback?: Feedback
  getFeedback?: () => Feedback
  prState?: string
  getPrState?: () => string
  ensureIssueClosed?: GitHub["ensureIssueClosed"]
  runKilo?: Kilo["runKilo"]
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

  const git: Git = {
    currentBranch: async () => "feat/mvp",
    status: async () => "",
    isDirty: async () => false,
    refExists: async () => true,
    checkout: async () => undefined,
    createBranch: async () => undefined,
    headSha: async () => "sha1",
    remoteHeadSha: async () => "sha1",
    ...options.git,
  }

  const github: GitHub = {
    resolveMilestone: async () => options.milestone ?? { filter: "MVP", title: "MVP" },
    listIssues: async () => options.issues ?? [],
    findPr: async (_branch, state) => {
      if (state === "all") return options.prAll ?? null
      if (options.getPrOpen) return options.getPrOpen()
      return options.prOpen ?? null
    },
    prFeedback: async () => {
      if (options.getFeedback) return options.getFeedback()
      return options.feedback ?? emptyFeedback()
    },
    prState: async () => (options.getPrState ? options.getPrState() : options.prState ?? "OPEN"),
    ensureIssueClosed:
      options.ensureIssueClosed ?? (async () => true),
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

describe("phase completion: PR creation and review", () => {
  it("creates a PR, retries review on the fallback model and finishes the phase", async () => {
    let pr: PrInfo | null = null
    let feedback = emptyFeedback()
    let reviewModelCalls = 0

    const harness = createHarness({
      getPrOpen: () => pr,
      getFeedback: () => feedback,
      runKilo: async (prompt, _config, model) => {
        if (prompt.startsWith("Создай PR")) {
          pr = { number: 9, url: "https://x/pull/9", state: "OPEN" }
          return
        }
        reviewModelCalls++
        if (model === "model-primary") throw new Error("primary model failed")
        feedback = feedbackOf([
          reviewEntry("RALPH_REVIEW_VERDICT: APPROVE", 1000, "COMMENTED"),
        ])
      },
    })

    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: false }],
      fixEnabled: false,
      model: "model-main",
      reviewModel: "model-primary",
      reviewFallbackModel: "model-fallback",
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")

    expect(pr).toEqual({ number: 9, url: "https://x/pull/9", state: "OPEN" })
    expect(reviewModelCalls).toBe(2)
    expect(harness.runCalls.map((call) => call.model)).toEqual([
      "model-primary",
      "model-primary",
      "model-fallback",
    ])
    expect(harness.runCalls[0].prompt).toContain("Создай PR из ветки feat/mvp в main")
    expect(harness.notifies.map((entry) => entry.event)).toEqual([
      "pr",
      "review",
      "phase",
    ])
    expect(harness.notifies[0].data).toMatchObject({ number: 9, url: "https://x/pull/9" })
    expect(harness.notifies[1].data).toMatchObject({
      pr: 9,
      verdict: "APPROVE",
    })
    expect(state.phaseIndex).toBe(1)
    expect(state.count).toBe(0)
    expect(harness.logs.join("\n")).toContain("Ревью не опубликовано: primary model failed")
    expect(harness.logs.join("\n")).toContain("Повторное ревью на model-fallback")
    expect(harness.logs.join("\n")).toContain("Вердикт ревью PR #9: APPROVE")
  })

  it("throws when no model publishes a review", async () => {
    const harness = createHarness({
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      runKilo: async () => {
        throw new Error("kilo run stopped")
      },
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp" }],
      fixEnabled: false,
      finalizeEnabled: false,
      reviewModel: "model-only",
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).rejects.toThrow(
      /Code review для PR #9 не опубликован: kilo run stopped/,
    )
    expect(state.phaseIndex).toBe(0)
    expect(harness.logs.join("\n")).toContain("Ревью не опубликовано: kilo run stopped")
  })

  it("skips PR creation when the branch PR is already merged", async () => {
    const harness = createHarness({
      prAll: { number: 9, url: "https://x/pull/9", state: "MERGED" },
      runKilo: async () => {
        throw new Error("kilo should not run for a merged PR")
      },
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: false }],
      fixEnabled: false,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(harness.runCalls).toHaveLength(0)
    expect(harness.logs.join("\n")).toContain("уже merged")
    expect(state.phaseIndex).toBe(1)
  })

  it("notifies already existing reviews without rerunning review when fixEnabled is false", async () => {
    const harness = createHarness({
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      feedback: feedbackOf([
        reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED"),
      ]),
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp" }],
      fixEnabled: false,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(harness.runCalls).toHaveLength(0)
    expect(harness.logs.join("\n")).toContain("повторное ревью не требуется")
    expect(harness.logs.join("\n")).toContain("Финальный промпт пропущен")
  })
})

describe("fix loop and verdicts", () => {
  it("reuses CHANGES_REQUESTED for the same head, fixes, re-reviews and finishes", async () => {
    let head = "sha1"
    let feedback = feedbackOf([
      reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED", "abc123"),
    ])
    let feedbackCalls = 0

    const harness = createHarness({
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      getFeedback: () => {
        feedbackCalls++
        if (feedbackCalls === 2) {
          return feedbackOf(
            [reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED", "abc123")],
            "sha2",
          )
        }
        if (feedbackCalls >= 3) {
          return feedbackOf(
            [
              reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED", "abc123"),
              reviewEntry("RALPH_REVIEW_VERDICT: APPROVE", 2000, "COMMENTED", "sha2"),
            ],
            "sha2",
          )
        }
        return feedback
      },
      git: {
        headSha: async () => head,
        remoteHeadSha: async () => head,
      },
      runKilo: async (prompt) => {
        if (prompt.startsWith("В PR #9") && prompt.includes("попытка")) {
          head = "sha2"
        }
      },
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: false }],
      fixEnabled: true,
      model: "model-main",
      fixMaxIterations: 3,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")

    expect(harness.runCalls).toHaveLength(2)
    expect(harness.runCalls[0].prompt).toContain("это попытка 1 из 3")
    expect(harness.runCalls[1].prompt).toContain("Проведи code review PR #9")
    expect(harness.notifies.map((entry) => entry.event)).toEqual([
      "fix",
      "review",
      "phase",
    ])
    expect(harness.notifies[0].data).toMatchObject({
      pr: 9,
      iteration: 1,
      maxIterations: 3,
      sha: "sha2",
    })
    expect(state.fixAttempts).toBe(0)
    expect(state.fixPendingReview).toBe(false)
    expect(state.phaseIndex).toBe(1)
    expect(harness.logs.join("\n")).toContain("CHANGES_REQUESTED) для текущего HEAD abc123")
    expect(harness.logs.join("\n")).toContain("Раунд исправлений 1/3 для PR #9")
    expect(harness.logs.join("\n")).toContain("Исправления закоммичены и запушены: sha2")
  })

  it("re-runs review when CHANGES_REQUESTED predates the current head", async () => {
    let feedbackCalls = 0
    const harness = createHarness({
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      getFeedback: () => {
        feedbackCalls++
        if (feedbackCalls <= 2) {
          return feedbackOf(
            [reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED", "old")],
            "abc123",
          )
        }
        return feedbackOf(
          [
            reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED", "old"),
            reviewEntry("RALPH_REVIEW_VERDICT: APPROVE", 2000, "COMMENTED", "abc123"),
          ],
          "abc123",
        )
      },
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: false }],
      fixEnabled: true,
      model: "model-main",
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(harness.runCalls).toHaveLength(1)
    expect(harness.runCalls[0].prompt).toContain("Проведи code review PR #9")
    expect(harness.logs.join("\n")).toContain("появились новые коммиты")
    expect(state.phaseIndex).toBe(1)
  })

  it("throws when the review verdict cannot be determined", async () => {
    let feedbackCalls = 0
    const harness = createHarness({
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      getFeedback: () => {
        feedbackCalls++
        if (feedbackCalls <= 2) {
          return feedbackOf([reviewEntry("no verdict here", 1000, "COMMENTED")], "abc123")
        }
        return feedbackOf(
          [
            reviewEntry("no verdict here", 1000, "COMMENTED"),
            reviewEntry("still unclear", 2000, "COMMENTED"),
          ],
          "abc123",
        )
      },
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: false }],
      fixEnabled: true,
      model: "model-main",
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).rejects.toThrow(
      /не удалось определить вердикт ревью PR #9/,
    )
    expect(harness.runCalls).toHaveLength(1)
  })

  it("throws when fix attempts are exhausted", async () => {
    const harness = createHarness({
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      feedback: feedbackOf(
        [reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED", "abc123")],
        "abc123",
      ),
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: false }],
      fixEnabled: true,
      fixMaxIterations: 1,
    }
    const state = initial({ fixAttempts: 1 })

    await expect(runStep(harness.services, config, state, {})).rejects.toThrow(
      /не готов к мержу после 1 раундов исправлений/,
    )
    expect(harness.runCalls).toHaveLength(0)
  })

  const fixFailureCases: Array<{
    name: string
    git: Partial<Git>
    message: RegExp
  }> = [
    {
      name: "branch switched by the fix session",
      git: { currentBranch: async () => "other-branch" },
      message: /переключила ветку/,
    },
    {
      name: "dirty tree after the fix session",
      git: { status: async () => " M src/file.ts" },
      message: /остались незакоммиченные изменения/,
    },
    {
      name: "no new commits after the fix session",
      git: { headSha: async () => "sha1", remoteHeadSha: async () => "sha1" },
      message: /не создала новых коммитов/,
    },
    {
      name: "unpushed commits after the fix session",
      git: {
        headSha: (() => {
          let call = 0
          return async () => {
            call++
            return call === 1 ? "sha1" : "sha2"
          }
        })(),
        remoteHeadSha: async () => "sha1",
      },
      message: /не запушены/,
    },
  ]

  it.each(fixFailureCases)("fails when $name", async ({ git, message }) => {
    const harness = createHarness({
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      feedback: feedbackOf(
        [reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED", "abc123")],
        "abc123",
      ),
      git,
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: false }],
      fixEnabled: true,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).rejects.toThrow(message)
    expect(state.fixAttempts).toBe(1)
    expect(state.fixPendingReview).toBe(true)
  })
})

describe("finalize", () => {
  it("skips finalize when the last verdict is not APPROVE", async () => {
    const harness = createHarness({
      prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
      feedback: feedbackOf([
        reviewEntry("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", 1000, "COMMENTED"),
      ]),
    })
    const config: Config = {
      active: true,
      phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: true }],
      fixEnabled: false,
    }
    const state = initial()

    await expect(runStep(harness.services, config, state, {})).resolves.toBe("next")
    expect(harness.runCalls).toHaveLength(0)
    expect(harness.logs.join("\n")).toContain("Финальный промпт пропущен")
    expect(state.phaseIndex).toBe(1)
  })

  const finalizeFailureCases: Array<{
    name: string
    prState: string
    git: Partial<Git>
    message: RegExp
  }> = [
    {
      name: "the PR is not merged",
      prState: "OPEN",
      git: {},
      message: /финальный промпт не смержил PR #9/,
    },
    {
      name: "the branch is not the base branch",
      prState: "MERGED",
      git: { currentBranch: async () => "feat/mvp" },
      message: /текущая ветка feat\/mvp, ожидалась main/,
    },
    {
      name: "the tree is dirty",
      prState: "MERGED",
      git: { currentBranch: async () => "main", status: async () => " M file" },
      message: /после финального промпта остались незакоммиченные изменения/,
    },
  ]

  it.each(finalizeFailureCases)(
    "fails finalize when $name",
    async ({ prState, git, message }) => {
      const harness = createHarness({
        prOpen: { number: 9, url: "https://x/pull/9", state: "OPEN" },
        feedback: feedbackOf([
          reviewEntry("RALPH_REVIEW_VERDICT: APPROVE", 1000, "COMMENTED"),
        ]),
        prState,
        git,
      })
      const config: Config = {
        active: true,
        phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: true }],
        fixEnabled: false,
        switchBranch: false,
        baseBranch: "main",
      }
      const state = initial()

      await expect(runStep(harness.services, config, state, {})).rejects.toThrow(message)
      expect(state.phaseIndex).toBe(0)
    },
  )
})
