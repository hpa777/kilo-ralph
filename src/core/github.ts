import type { ExecFile, Issue, Logger, Phase, PrInfo, Verdict } from "./types.js"

export type FeedbackEntry = {
  body: string
  at: number
  state?: string
  commit?: string | null
}

export type Feedback = {
  reviews: number
  comments: number
  total: number
  headOid: string
  reviewEntries: FeedbackEntry[]
  commentEntries: FeedbackEntry[]
}

export type MilestoneRef = {
  filter: string
  title: string
}

export type GitHub = {
  resolveMilestone: (raw: string) => Promise<MilestoneRef>
  listIssues: (milestone: string) => Promise<Issue[]>
  findPr: (branch: string, state: "open" | "all") => Promise<PrInfo | null>
  prFeedback: (prNumber: number) => Promise<Feedback>
  prState: (prNumber: number) => Promise<string>
  ensureIssueClosed: (issue: Issue, phase: Phase, close: boolean) => Promise<boolean>
}

function timestamp(value: string | null | undefined): number {
  const parsed = Date.parse(value ?? "")
  return Number.isNaN(parsed) ? 0 : parsed
}

function verdictFromText(text: string): Verdict {
  return /^APPROVE$/i.test(text.trim()) ? "approve" : "changes"
}

export function parseVerdict(body: string): Verdict {
  const marker = body.match(
    /RALPH_REVIEW_VERDICT\s*:?\s*(APPROVE|NEEDS[_ ]WORK|CHANGES[_ ]REQUESTED|REQUEST[_ ]CHANGES)/i,
  )
  if (marker) return verdictFromText(marker[1])
  const summaryLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^#{1,6}\s*Итог/i.test(line))
  if (!summaryLine) return "unknown"
  const approved = /APPROVE/i.test(summaryLine)
  const changes = /REQUEST[_ ]CHANGES|NEEDS[_ ]WORK/i.test(summaryLine)
  if (approved && !changes) return "approve"
  if (changes && !approved) return "changes"
  return "unknown"
}

export function parseEntryVerdict(entry: FeedbackEntry): Verdict {
  if (entry.state === "APPROVED") return "approve"
  if (entry.state === "CHANGES_REQUESTED") return "changes"
  return parseVerdict(entry.body)
}

export function newestVerdictEntry(
  reviewEntries: FeedbackEntry[],
  commentEntries: FeedbackEntry[],
): FeedbackEntry | null {
  const ordered = [...reviewEntries, ...commentEntries]
    .sort((a, b) => a.at - b.at)
    .reverse()
  for (const entry of ordered) {
    if (parseEntryVerdict(entry) !== "unknown") return entry
  }
  return null
}

export function newestVerdict(
  reviewEntries: FeedbackEntry[],
  commentEntries: FeedbackEntry[],
): Verdict | null {
  const entry = newestVerdictEntry(reviewEntries, commentEntries)
  return entry ? parseEntryVerdict(entry) : null
}

export function verdictLabel(verdict: Verdict): string {
  if (verdict === "approve") return "APPROVE"
  if (verdict === "changes") return "CHANGES_REQUESTED"
  return "не определён"
}

export function createGitHub(
  directory: string,
  execFile: ExecFile,
  logger: Logger,
): GitHub {
  const milestoneCache = new Map<string, MilestoneRef>()
  let repoCache: string | null = null

  async function currentRepo(): Promise<string> {
    if (repoCache) return repoCache
    const stdout = await execFile(
      "gh",
      ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
      { cwd: directory },
    )
    repoCache = stdout.trim()
    return repoCache
  }

  return {
    async resolveMilestone(raw: string): Promise<MilestoneRef> {
      const value = raw.trim()
      if (!value) throw new Error("milestone не задан в ralph.config.json")

      const cached = milestoneCache.get(value)
      if (cached) return cached

      const url = value.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/milestone\/(\d+)\/?$/)
      const number = url ? url[3] : /^\d+$/.test(value) ? value : null

      let resolved: MilestoneRef
      if (number) {
        const repo = url ? `${url[1]}/${url[2]}` : await currentRepo()
        const title = (
          await execFile(
            "gh",
            ["api", `repos/${repo}/milestones/${number}`, "--jq", ".title"],
            { cwd: directory },
          )
        ).trim()
        resolved = { filter: number, title }
      } else {
        resolved = { filter: value, title: value }
      }

      milestoneCache.set(value, resolved)
      return resolved
    },

    async listIssues(milestone: string): Promise<Issue[]> {
      if (!milestone) throw new Error("milestone не задан в ralph.config.json")
      const stdout = await execFile(
        "gh",
        [
          "issue",
          "list",
          "--milestone",
          milestone,
          "--state",
          "open",
          "--json",
          "number,title,url",
          "--limit",
          "1000",
        ],
        { cwd: directory },
      )
      return (JSON.parse(stdout) as Issue[]).sort((a, b) => a.number - b.number)
    },

    async findPr(branch: string, state: "open" | "all"): Promise<PrInfo | null> {
      const stdout = await execFile(
        "gh",
        [
          "pr",
          "list",
          "--head",
          branch,
          "--state",
          state,
          "--json",
          "number,url,state",
          "--limit",
          "10",
        ],
        { cwd: directory },
      )
      const prs = JSON.parse(stdout) as PrInfo[]
      return prs[0] ?? null
    },

    async prFeedback(prNumber: number): Promise<Feedback> {
      const stdout = await execFile(
        "gh",
        ["pr", "view", String(prNumber), "--json", "reviews,comments,headRefOid"],
        { cwd: directory },
      )
      const data = JSON.parse(stdout) as {
        reviews?: Array<{
          body?: string | null
          state?: string | null
          submittedAt?: string | null
          commit?: { oid?: string | null } | null
        }>
        comments?: Array<{ body?: string | null; createdAt?: string | null }>
        headRefOid?: string | null
      }
      const reviews = Array.isArray(data.reviews) ? data.reviews : []
      const comments = Array.isArray(data.comments) ? data.comments : []
      return {
        reviews: reviews.length,
        comments: comments.length,
        total: reviews.length + comments.length,
        headOid: data.headRefOid ?? "",
        reviewEntries: reviews.map((review) => ({
          body: review.body ?? "",
          at: timestamp(review.submittedAt),
          state: review.state ?? "",
          commit: review.commit?.oid ?? null,
        })),
        commentEntries: comments.map((comment) => ({
          body: comment.body ?? "",
          at: timestamp(comment.createdAt),
        })),
      }
    },

    async prState(prNumber: number): Promise<string> {
      const stdout = await execFile(
        "gh",
        ["pr", "view", String(prNumber), "--json", "state", "--jq", ".state"],
        { cwd: directory },
      )
      return stdout.trim().toUpperCase()
    },

    async ensureIssueClosed(issue: Issue, phase: Phase, close: boolean): Promise<boolean> {
      const state = await execFile(
        "gh",
        ["issue", "view", String(issue.number), "--json", "state", "--jq", ".state"],
        { cwd: directory },
      )
      // The issue was picked from the open list, so a closed state here means it was
      // closed during the step — by the agent or by this loop. Both count as closed.
      if (state.trim().toUpperCase() !== "OPEN") {
        logger.log(`Issue #${issue.number} уже закрыта`)
        return true
      }
      if (!close) return false

      const comment = `Реализовано автоматически (ralph, ветка ${phase.branch ?? "—"}).`
      await execFile("gh", ["issue", "close", String(issue.number), "--comment", comment], {
        cwd: directory,
      })
      logger.log(`✅ Issue #${issue.number} закрыта`)
      return true
    },
  }
}
