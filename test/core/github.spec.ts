import { describe, expect, it } from "vitest"
import {
  createGitHub,
  newestVerdict,
  newestVerdictEntry,
  parseEntryVerdict,
  parseVerdict,
  verdictLabel,
  type Feedback,
} from "../../src/core/github"
import type { ExecFile, Logger } from "../../src/core/types"

type Call = { command: string; args: string[]; cwd?: string }

function makeExec(handler: (call: Call) => string | Promise<string>) {
  const calls: Call[] = []
  const execFile: ExecFile = async (command, args, options) => {
    const call = { command, args, cwd: options?.cwd }
    calls.push(call)
    return handler(call)
  }
  return { execFile, calls }
}

function makeLogger() {
  const logs: string[] = []
  const logger: Logger = { log: (message) => logs.push(message), raw: () => undefined }
  return { logger, logs }
}

const emptyFeedback = (): Feedback => ({
  reviews: 0,
  comments: 0,
  total: 0,
  headOid: "",
  reviewEntries: [],
  commentEntries: [],
})

describe("verdict parsing", () => {
  it("parses explicit review markers", () => {
    expect(parseVerdict("text\nRALPH_REVIEW_VERDICT: APPROVE\nmore")).toBe("approve")
    expect(parseVerdict("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED")).toBe("changes")
    expect(parseVerdict("RALPH_REVIEW_VERDICT: NEEDS WORK")).toBe("changes")
    expect(parseVerdict("RALPH_REVIEW_VERDICT: REQUEST CHANGES")).toBe("changes")
    expect(parseVerdict("RALPH_REVIEW_VERDICT APPROVE")).toBe("approve")
  })

  it("falls back to the Итог heading", () => {
    expect(parseVerdict("### Итог: APPROVE")).toBe("approve")
    expect(parseVerdict("## Итог: нужны правки REQUEST_CHANGES")).toBe("changes")
    expect(parseVerdict("### Итог: NEEDS WORK")).toBe("changes")
  })

  it("returns unknown for missing, conflicting or ambiguous verdicts", () => {
    expect(parseVerdict("no verdict here")).toBe("unknown")
    expect(parseVerdict("### Итог: APPROVE и NEEDS WORK")).toBe("unknown")
    expect(parseVerdict("### Итог: всё хорошо")).toBe("unknown")
  })

  it("prefers the marker over the summary heading", () => {
    expect(
      parseVerdict("### Итог: CHANGES_REQUESTED\nRALPH_REVIEW_VERDICT: APPROVE"),
    ).toBe("approve")
  })

  it("maps GitHub review state before the body", () => {
    expect(parseEntryVerdict({ body: "CHANGES_REQUESTED", at: 1, state: "APPROVED" })).toBe(
      "approve",
    )
    expect(parseEntryVerdict({ body: "APPROVE", at: 1, state: "CHANGES_REQUESTED" })).toBe(
      "changes",
    )
    expect(parseEntryVerdict({ body: "RALPH_REVIEW_VERDICT: APPROVE", at: 1, state: "COMMENTED" })).toBe(
      "approve",
    )
  })

  it("picks the newest non-unknown entry across reviews and comments", () => {
    const reviews = [
      { body: "RALPH_REVIEW_VERDICT: APPROVE", at: 100 },
      { body: "unclear", at: 300 },
    ]
    const comments = [
      { body: "RALPH_REVIEW_VERDICT: CHANGES_REQUESTED", at: 200 },
      { body: "RALPH_REVIEW_VERDICT: APPROVE", at: 400 },
    ]
    expect(newestVerdictEntry(reviews, comments)?.at).toBe(400)
    expect(newestVerdict(reviews, comments)).toBe("approve")

    const unknownOnly = [{ body: "nothing", at: 10 }]
    expect(newestVerdictEntry(unknownOnly, [])).toBeNull()
    expect(newestVerdict(unknownOnly, [])).toBeNull()

    const unparseable = [{ body: "RALPH_REVIEW_VERDICT: APPROVE", at: 0 }]
    const dated = [{ body: "x", at: 5 }]
    expect(newestVerdictEntry(unparseable, [])?.at).toBe(0)
    expect(newestVerdictEntry(dated, [])).toBeNull()
  })

  it("labels verdicts", () => {
    expect(verdictLabel("approve")).toBe("APPROVE")
    expect(verdictLabel("changes")).toBe("CHANGES_REQUESTED")
    expect(verdictLabel("unknown")).toBe("не определён")
  })
})

describe("milestones and issues", () => {
  it("resolves a milestone name without calling gh", async () => {
    const { execFile, calls } = makeExec(() => "")
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    await expect(github.resolveMilestone("MVP")).resolves.toEqual({
      filter: "MVP",
      title: "MVP",
    })
    expect(calls).toHaveLength(0)
  })

  it("resolves a numeric milestone via repository and api and caches it", async () => {
    const { execFile, calls } = makeExec(({ args }) => {
      if (args[0] === "repo") return "owner/repo\n"
      if (args[0] === "api") return "Webhooks\n"
      throw new Error(`unexpected ${args.join(" ")}`)
    })
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    await expect(github.resolveMilestone("4")).resolves.toEqual({
      filter: "4",
      title: "Webhooks",
    })
    expect(calls).toEqual([
      {
        command: "gh",
        args: ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
        cwd: "/repo",
      },
      {
        command: "gh",
        args: ["api", "repos/owner/repo/milestones/4", "--jq", ".title"],
        cwd: "/repo",
      },
    ])

    await expect(github.resolveMilestone("4")).resolves.toEqual({
      filter: "4",
      title: "Webhooks",
    })
    expect(calls).toHaveLength(2)
  })

  it("resolves a milestone URL directly from the URL repository", async () => {
    const { execFile, calls } = makeExec(({ args }) => {
      if (args[0] === "api") return "Мой milestone\n"
      throw new Error(`unexpected ${args.join(" ")}`)
    })
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    await expect(
      github.resolveMilestone("https://github.com/org/proj/milestone/7"),
    ).resolves.toEqual({ filter: "7", title: "Мой milestone" })
    expect(calls).toEqual([
      {
        command: "gh",
        args: ["api", "repos/org/proj/milestones/7", "--jq", ".title"],
        cwd: "/repo",
      },
    ])
  })

  it("rejects an empty milestone", async () => {
    const { execFile } = makeExec(() => "")
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    await expect(github.resolveMilestone("  ")).rejects.toThrow(
      "milestone не задан в ralph.config.json",
    )
  })

  it("lists issues sorted by number", async () => {
    const { execFile, calls } = makeExec(() =>
      JSON.stringify([
        { number: 5, title: "five", url: "u5" },
        { number: 2, title: "two", url: "u2" },
        { number: 9, title: "nine", url: "u9" },
      ]),
    )
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    const issues = await github.listIssues("MVP")
    expect(issues.map((issue) => issue.number)).toEqual([2, 5, 9])
    expect(calls[0].args).toEqual([
      "issue",
      "list",
      "--milestone",
      "MVP",
      "--state",
      "open",
      "--json",
      "number,title,url",
      "--limit",
      "1000",
    ])
  })
})

describe("pull requests and issues", () => {
  it("passes the configured timeout to gh commands", async () => {
    let seenTimeout: number | undefined
    const execFile: ExecFile = async (_command, _args, options) => {
      seenTimeout = options?.timeout
      return "[]"
    }
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger, { timeoutMs: 5000 })
    await expect(github.findPr("feat/mvp", "all")).resolves.toBeNull()
    expect(seenTimeout).toBe(5000)
  })

  it("returns the existing PR for a branch", async () => {
    const { execFile, calls } = makeExec(() =>
      JSON.stringify([{ number: 12, url: "https://x/pr/12", state: "OPEN" }]),
    )
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    await expect(github.findPr("feat/mvp", "open")).resolves.toEqual({
      number: 12,
      url: "https://x/pr/12",
      state: "OPEN",
    })
    expect(calls[0].args).toEqual([
      "pr",
      "list",
      "--head",
      "feat/mvp",
      "--state",
      "open",
      "--json",
      "number,url,state",
      "--limit",
      "10",
    ])
  })

  it("returns null when no PR exists", async () => {
    const { execFile } = makeExec(() => "[]")
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    await expect(github.findPr("feat/mvp", "all")).resolves.toBeNull()
  })

  it("closes an open issue with the branch comment", async () => {
    const { execFile, calls } = makeExec(({ args }) => {
      if (args[1] === "view") return "OPEN\n"
      return ""
    })
    const { logger, logs } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    const closed = await github.ensureIssueClosed(
      { number: 5, title: "five", url: "u5" },
      { milestone: "MVP", branch: "feat/mvp" },
      true,
    )
    expect(closed).toBe(true)
    expect(calls[1].args).toEqual([
      "issue",
      "close",
      "5",
      "--comment",
      "Реализовано автоматически (ralph, ветка feat/mvp).",
    ])
    expect(logs).toContain("✅ Issue #5 закрыта")
  })

  it("respects closeIssues false and treats an already closed issue as closed", async () => {
    const open = makeExec(() => "OPEN\n")
    const { logger, logs } = makeLogger()
    const github = createGitHub("/repo", open.execFile, logger)
    await expect(
      github.ensureIssueClosed({ number: 5, title: "five", url: "u5" }, { milestone: "MVP" }, false),
    ).resolves.toBe(false)
    expect(open.calls).toHaveLength(1)

    const closed = makeExec(() => "CLOSED\n")
    const closedGithub = createGitHub("/repo", closed.execFile, logger)
    await expect(
      closedGithub.ensureIssueClosed({ number: 5, title: "five", url: "u5" }, { milestone: "MVP" }, true),
    ).resolves.toBe(true)
    expect(closed.calls).toHaveLength(1)
    expect(logs).toContain("Issue #5 уже закрыта")
  })

  it("parses PR feedback entries and head oid", async () => {
    const { execFile } = makeExec(() =>
      JSON.stringify({
        headRefOid: "abc123",
        reviews: [
          {
            body: "RALPH_REVIEW_VERDICT: APPROVE",
            state: "COMMENTED",
            submittedAt: "2026-01-01T00:00:00Z",
            commit: { oid: "abc123" },
          },
        ],
        comments: [{ body: "note", createdAt: "2026-01-02T00:00:00Z" }],
      }),
    )
    const { logger } = makeLogger()
    const github = createGitHub("/repo", execFile, logger)

    const feedback = await github.prFeedback(7)
    expect(feedback.reviews).toBe(1)
    expect(feedback.comments).toBe(1)
    expect(feedback.total).toBe(2)
    expect(feedback.headOid).toBe("abc123")
    expect(feedback.reviewEntries[0]).toEqual({
      body: "RALPH_REVIEW_VERDICT: APPROVE",
      at: Date.parse("2026-01-01T00:00:00Z"),
      state: "COMMENTED",
      commit: "abc123",
    })
    expect(feedback.commentEntries[0].at).toBe(Date.parse("2026-01-02T00:00:00Z"))

    const { execFile: emptyExec } = makeExec(() => "{}")
    const emptyGithub = createGitHub("/repo", emptyExec, logger)
    expect(await emptyGithub.prFeedback(8)).toEqual(emptyFeedback())
  })
})
