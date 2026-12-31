import { describe, expect, it } from "vitest"
import { createGit, ensureBranch } from "../../src/core/git"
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

describe("createGit", () => {
  it("runs git in the project directory and trims outputs", async () => {
    const { execFile, calls } = makeExec(({ args }) => {
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "feat/mvp\n"
      if (args[0] === "status") return " M file.ts\n"
      if (args[0] === "rev-parse" && args[1] === "HEAD") return "sha123\n"
      if (args[0] === "ls-remote") return "deadbeef\trefs/heads/feat/mvp\n"
      if (args[0] === "rev-parse" && args[1] === "--verify") return ""
      return ""
    })
    const git = createGit("/repo", execFile)

    expect(await git.currentBranch()).toBe("feat/mvp")
    expect(await git.status()).toBe("M file.ts")
    expect(await git.isDirty()).toBe(true)
    expect(await git.refExists("refs/heads/feat/mvp")).toBe(true)
    expect(await git.headSha()).toBe("sha123")
    expect(await git.remoteHeadSha("feat/mvp")).toBe("deadbeef")
    expect(calls.every((call) => call.command === "git" && call.cwd === "/repo")).toBe(true)
    expect(calls[0].args).toEqual(["rev-parse", "--abbrev-ref", "HEAD"])
  })

  it("returns false for a missing ref and empty remote sha", async () => {
    const { execFile } = makeExec(({ args }) => {
      if (args[1] === "--verify") throw new Error("fatal: needed a single revision")
      if (args[0] === "ls-remote") return "\n"
      return ""
    })
    const git = createGit("/repo", execFile)

    expect(await git.refExists("refs/heads/missing")).toBe(false)
    expect(await git.remoteHeadSha("missing")).toBe("")
  })

  it("runs checkout, createBranch and reports clean and dirty status", async () => {
    let statusOutput = ""
    const { execFile, calls } = makeExec(({ args }) => {
      if (args[0] === "status") return statusOutput
      return ""
    })
    const git = createGit("/repo", execFile)

    expect(await git.isDirty()).toBe(false)
    statusOutput = " M dirty.ts\n"
    expect(await git.isDirty()).toBe(true)

    await git.checkout("feat/mvp")
    await git.createBranch("feat/new")
    expect(calls.slice(-2)).toEqual([
      { command: "git", args: ["checkout", "feat/mvp"], cwd: "/repo" },
      { command: "git", args: ["checkout", "-b", "feat/new"], cwd: "/repo" },
    ])
  })
})

describe("ensureBranch", () => {
  function branchGit(options: { current?: string; dirty?: boolean; local?: boolean; remote?: boolean } = {}) {
    const calls: string[] = []
    return {
      calls,
      git: {
        currentBranch: async () => options.current ?? "main",
        status: async () => (options.dirty ? " M file.ts" : ""),
        isDirty: async () => options.dirty === true,
        refExists: async (ref: string) => {
          calls.push(`refExists:${ref}`)
          return ref.startsWith("refs/heads/") ? options.local === true : options.remote === true
        },
        checkout: async (branch: string) => {
          calls.push(`checkout:${branch}`)
        },
        createBranch: async (branch: string) => {
          calls.push(`createBranch:${branch}`)
        },
        headSha: async () => "sha1",
        remoteHeadSha: async () => "sha1",
      },
    }
  }

  it("skips switching when switchBranch is false, branch is empty or already current", async () => {
    for (const input of [
      { config: { switchBranch: false }, phase: { milestone: "M", branch: "feat/mvp" } },
      { config: {}, phase: { milestone: "M" } },
      { config: {}, phase: { milestone: "M", branch: "feat/mvp" } },
    ]) {
      const { git, calls } = branchGit({ current: "feat/mvp" })
      await ensureBranch(git, input.phase, input.config, makeLogger().logger)
      expect(calls).toEqual([])
    }
  })

  it("refuses to switch on a dirty working tree", async () => {
    const { git } = branchGit({ current: "main", dirty: true })
    await expect(
      ensureBranch(git, { milestone: "M", branch: "feat/mvp" }, {}, makeLogger().logger),
    ).rejects.toThrow("нельзя переключиться на feat/mvp: есть незакоммиченные изменения")
  })

  it("checks out an existing local branch", async () => {
    const { git, calls } = branchGit({ local: true })
    const { logger, logs } = makeLogger()
    await ensureBranch(git, { milestone: "M", branch: "feat/mvp" }, {}, logger)

    expect(calls).toEqual(["refExists:refs/heads/feat/mvp", "checkout:feat/mvp"])
    expect(logs).toContain("🌿 Переключено на ветку feat/mvp")
  })

  it("checks out a branch that exists only on origin", async () => {
    const { git, calls } = branchGit({ remote: true })
    await ensureBranch(git, { milestone: "M", branch: "feat/mvp" }, {}, makeLogger().logger)

    expect(calls).toEqual([
      "refExists:refs/heads/feat/mvp",
      "refExists:refs/remotes/origin/feat/mvp",
      "checkout:feat/mvp",
    ])
  })

  it("creates a new branch when neither local nor remote exists", async () => {
    const { git, calls } = branchGit()
    await ensureBranch(git, { milestone: "M", branch: "feat/mvp" }, {}, makeLogger().logger)

    expect(calls).toEqual([
      "refExists:refs/heads/feat/mvp",
      "refExists:refs/remotes/origin/feat/mvp",
      "createBranch:feat/mvp",
    ])
  })
})
