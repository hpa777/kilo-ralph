import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { formatDoctorReport, runDoctor, type DoctorOptions } from "../src/doctor"
import type { Kilo } from "../src/core/kilo"
import type { GitHub, MilestoneRef } from "../src/core/github"
import type { ExecFile, Issue } from "../src/core/types"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ralph-doctor-"))
}

function writeConfig(dir: string, config: Record<string, unknown>): void {
  mkdirSync(join(dir, ".agents"), { recursive: true })
  writeFileSync(join(dir, ".agents", "ralph.config.json"), JSON.stringify(config))
}

const okExecFile: ExecFile = async () => ""

const okKilo: Pick<Kilo, "resolveKilo"> = {
  resolveKilo: async () => "/usr/bin/kilo",
}

function makeGitHub(options: {
  milestone?: MilestoneRef
  issues?: Issue[]
  milestoneError?: string
  issuesError?: string
} = {}): Pick<GitHub, "resolveMilestone" | "listIssues"> & {
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    async resolveMilestone(raw: string): Promise<MilestoneRef> {
      calls.push(`milestone:${raw}`)
      if (options.milestoneError) throw new Error(options.milestoneError)
      return options.milestone ?? { filter: "MVP", title: "MVP" }
    },
    async listIssues(milestone: string): Promise<Issue[]> {
      calls.push(`issues:${milestone}`)
      if (options.issuesError) throw new Error(options.issuesError)
      return (
        options.issues ?? [
          { number: 1, title: "First", url: "https://github.com/o/r/issues/1" },
          { number: 2, title: "Second", url: "https://github.com/o/r/issues/2" },
        ]
      )
    },
  }
}

function baseOptions(dir: string, overrides: Partial<DoctorOptions> = {}): DoctorOptions {
  return {
    directory: dir,
    env: {},
    homeDir: join(dir, "home"),
    platform: "win32",
    nodeVersion: "20.11.0",
    execFile: okExecFile,
    kilo: okKilo,
    github: makeGitHub(),
    ...overrides,
  }
}

describe("runDoctor", () => {
  it("passes when environment, config, milestone and issues are healthy", async () => {
    const dir = tempDir()
    try {
      writeConfig(dir, { active: true, milestone: "MVP", prompt: "do {issue}" })
      const github = makeGitHub()
      const report = await runDoctor(baseOptions(dir, { github }))

      expect(report.ok).toBe(true)
      expect(report.checks.map((check) => check.name)).toEqual([
        "node",
        "config",
        "git",
        "gh",
        "gh-auth",
        "kilo",
        "milestone",
        "issues",
      ])
      expect(report.checks.every((check) => check.status === "ok")).toBe(true)
      expect(report.checks.find((check) => check.name === "milestone")?.detail).toContain("MVP")
      expect(report.checks.find((check) => check.name === "issues")?.detail).toContain("2")
      expect(github.calls).toEqual(["milestone:MVP", "issues:MVP"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fails on a missing config and skips milestone checks", async () => {
    const dir = tempDir()
    try {
      const report = await runDoctor(baseOptions(dir))
      expect(report.ok).toBe(false)
      const config = report.checks.find((check) => check.name === "config")
      expect(config?.status).toBe("fail")
      expect(config?.detail).toContain("конфиг не найден")
      expect(report.checks.find((check) => check.name === "milestone")?.status).toBe("warn")
      expect(report.checks.find((check) => check.name === "issues")?.status).toBe("warn")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fails on invalid JSON and on missing prompt", async () => {
    const dir = tempDir()
    try {
      mkdirSync(join(dir, ".agents"), { recursive: true })
      writeFileSync(join(dir, ".agents", "ralph.config.json"), "{ broken")
      const broken = await runDoctor(baseOptions(dir))
      expect(broken.ok).toBe(false)
      expect(broken.checks.find((check) => check.name === "config")?.detail).toContain(
        "некорректный JSON",
      )

      writeConfig(dir, { active: true, milestone: "MVP" })
      const noPrompt = await runDoctor(baseOptions(dir))
      expect(noPrompt.ok).toBe(false)
      expect(
        noPrompt.checks.some(
          (check) => check.name === "config" && check.status === "fail" && check.detail.includes("prompt"),
        ),
      ).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("warns when the loop is disabled without failing", async () => {
    const dir = tempDir()
    try {
      writeConfig(dir, { active: false, milestone: "MVP", prompt: "do {issue}" })
      const report = await runDoctor(baseOptions(dir))
      expect(report.ok).toBe(true)
      expect(
        report.checks.some(
          (check) => check.name === "config" && check.status === "warn" && check.detail.includes("active"),
        ),
      ).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports broken gh auth and skips github checks", async () => {
    const dir = tempDir()
    try {
      writeConfig(dir, { active: true, milestone: "MVP", prompt: "do {issue}" })
      const github = makeGitHub()
      const execFile: ExecFile = async (command, args) => {
        if (command === "gh" && args[0] === "auth") throw new Error("not logged in")
        return ""
      }
      const report = await runDoctor(baseOptions(dir, { execFile, github }))
      expect(report.ok).toBe(false)
      expect(report.checks.find((check) => check.name === "gh-auth")?.status).toBe("fail")
      expect(report.checks.find((check) => check.name === "milestone")?.status).toBe("warn")
      expect(report.checks.find((check) => check.name === "issues")?.status).toBe("warn")
      expect(github.calls).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports a missing milestone and failing issues lookup", async () => {
    const dir = tempDir()
    try {
      writeConfig(dir, { active: true, milestone: "Nope", prompt: "do {issue}" })
      const missingMilestone = await runDoctor(
        baseOptions(dir, { github: makeGitHub({ milestoneError: "milestone not found" }) }),
      )
      expect(missingMilestone.ok).toBe(false)
      const milestoneCheck = missingMilestone.checks.find((check) => check.name === "milestone")
      expect(milestoneCheck?.status).toBe("fail")
      expect(milestoneCheck?.detail).toContain("не найден")
      expect(missingMilestone.checks.find((check) => check.name === "issues")?.status).toBe("warn")

      const brokenIssues = await runDoctor(
        baseOptions(dir, { github: makeGitHub({ issuesError: "gh crashed" }) }),
      )
      expect(brokenIssues.ok).toBe(false)
      const issuesCheck = brokenIssues.checks.find((check) => check.name === "issues")
      expect(issuesCheck?.status).toBe("fail")
      expect(issuesCheck?.detail).toContain("gh crashed")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fails on unsupported Node.js and missing kilo", async () => {
    const dir = tempDir()
    try {
      writeConfig(dir, { active: true, milestone: "MVP", prompt: "do {issue}" })
      const report = await runDoctor(
        baseOptions(dir, {
          nodeVersion: "18.19.0",
          kilo: { resolveKilo: async () => null },
        }),
      )
      expect(report.ok).toBe(false)
      expect(report.checks.find((check) => check.name === "node")?.status).toBe("fail")
      const kiloCheck = report.checks.find((check) => check.name === "kilo")
      expect(kiloCheck?.status).toBe("fail")
      expect(kiloCheck?.detail).toContain("KILO_BIN")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("skips milestone checks when all phases are completed", async () => {
    const dir = tempDir()
    try {
      writeConfig(dir, {
        active: true,
        phases: [{ milestone: "MVP" }],
        prompt: "do {issue}",
      })
      writeFileSync(
        join(dir, ".agents", "ralph.iterations.json"),
        JSON.stringify({ version: 1, phaseIndex: 1, count: 0, fixAttempts: 0, fixPendingReview: false, telegramSent: [] }),
      )
      const github = makeGitHub()
      const report = await runDoctor(baseOptions(dir, { github }))
      expect(report.ok).toBe(true)
      expect(report.checks.find((check) => check.name === "milestone")?.status).toBe("warn")
      expect(github.calls).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("formats a human readable report with icons and summary", () => {
    const text = formatDoctorReport({
      ok: false,
      directory: "/repo",
      checks: [
        { name: "node", status: "ok", detail: "Node.js 20.11.0 (требуется >= 20)" },
        { name: "config", status: "warn", detail: 'цикл выключен: поставьте "active": true в конфиге' },
        { name: "gh", status: "fail", detail: "gh CLI недоступен" },
      ],
    })
    expect(text).toContain("✅ Node.js")
    expect(text).toContain("⚠️ Конфиг")
    expect(text).toContain("❌ gh")
    expect(text).toContain("Найдено проблем: 1")
    expect(text).toContain("Предупреждений: 1")
  })
})
