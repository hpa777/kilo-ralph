import { describe, expect, it } from "vitest"
import { runPreflight } from "../../src/core/preflight"
import type { Kilo } from "../../src/core/kilo"
import type { ExecFile } from "../../src/core/types"

function makeKilo(resolved: string | null): Pick<Kilo, "resolveKilo"> {
  return { resolveKilo: async () => resolved }
}

describe("runPreflight", () => {
  it("passes when git, gh, gh auth and kilo are available", async () => {
    const calls: string[][] = []
    const execFile: ExecFile = async (command, args) => {
      calls.push([command, ...args])
      return ""
    }

    const result = await runPreflight({
      directory: "/repo",
      execFile,
      kilo: makeKilo("/usr/bin/kilo"),
    })

    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(calls).toEqual([
      ["git", "--version"],
      ["gh", "--version"],
      ["gh", "auth", "status"],
    ])
    expect(result.checks.find((check) => check.name === "kilo")?.detail).toContain("/usr/bin/kilo")
  })

  it("reports missing tools and unauthenticated gh", async () => {
    const execFile: ExecFile = async (command, args) => {
      if (command === "git") throw new Error("git: not found")
      if (command === "gh" && args[0] === "auth") throw new Error("not logged into any host")
      return ""
    }

    const result = await runPreflight({
      directory: "/repo",
      execFile,
      kilo: makeKilo(null),
    })

    expect(result.ok).toBe(false)
    const failures = result.failures.join("\n")
    expect(failures).toContain("git недоступен")
    expect(failures).toContain("gh не авторизован: выполните gh auth login")
    expect(failures).toContain("kilo CLI не найден")
  })

  it("does not run gh auth status when gh is missing", async () => {
    const calls: string[][] = []
    const execFile: ExecFile = async (command, args) => {
      calls.push([command, ...args])
      if (command === "gh") throw new Error("gh: not found")
      return ""
    }

    const result = await runPreflight({
      directory: "/repo",
      execFile,
      kilo: makeKilo("kilo"),
    })

    expect(result.ok).toBe(false)
    expect(calls.filter((call) => call[0] === "gh")).toEqual([["gh", "--version"]])
  })
})
