import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  createIntegrationProject,
  createIntegrationRuntime,
  currentBranch,
  hasLockFile,
  lockPath,
  readFakeCalls,
  readFakeState,
  statePath,
} from "./helpers"

async function withProject<T>(
  project: ReturnType<typeof createIntegrationProject>,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } finally {
    project.cleanup()
  }
}

function kiloRuns(calls: ReturnType<typeof readFakeCalls>) {
  return calls.filter((call) => call.bin === "kilo" && call.args[0] === "run")
}

describe("integration: loop with real git and fake gh/kilo in PATH", () => {
  it("processes a successful issue iteration, closes the issue and releases the lock", async () => {
    const project = createIntegrationProject({
      config: {
        active: true,
        prompt: "Do issue #{issue}: {title} in {milestone} on {branch}",
        milestone: "MVP",
        branch: "feat/mvp",
      },
      state: {
        issues: [
          {
            number: 5,
            title: "Add webhooks",
            url: "https://github.com/owner/repo/issues/5",
            state: "OPEN",
          },
        ],
      },
    })

    await withProject(project, async () => {
      const { runtime } = createIntegrationRuntime(project)
      await expect(runtime.runLoop({ once: true, resetProgress: true })).resolves.toEqual({
        status: "once",
      })

      const state = runtime.readState()
      expect(state.count).toBe(1)
      expect(state.phaseIndex).toBe(0)
      expect(state.version).toBe(1)

      const fakeState = readFakeState(project)
      expect(fakeState.issues[0].state).toBe("CLOSED")
      expect(hasLockFile(project)).toBe(false)
      expect(currentBranch(project)).toBe("feat/mvp")

      const runs = kiloRuns(readFakeCalls(project))
      expect(runs).toHaveLength(1)
      expect(runs[0].args[1]).toBe(
        "Do issue #5: Add webhooks in MVP on feat/mvp",
      )
      expect(JSON.parse(readFileSync(statePath(project), "utf8"))).toMatchObject({
        count: 1,
        phaseIndex: 0,
      })
    })
  })

  it("fails cleanly when kilo run exits non-zero and does not close the issue", async () => {
    const project = createIntegrationProject({
      config: {
        active: true,
        prompt: "Do issue #{issue}",
        milestone: "MVP",
        branch: "feat/mvp",
      },
      state: {
        issues: [
          {
            number: 5,
            title: "Add webhooks",
            url: "https://github.com/owner/repo/issues/5",
            state: "OPEN",
          },
        ],
      },
      env: { KILO_RALPH_FAKE_KILO_EXIT: "1" },
    })

    await withProject(project, async () => {
      const { runtime, logs } = createIntegrationRuntime(project)
      await expect(runtime.runLoop({ once: true, resetProgress: true })).rejects.toThrow(
        /kilo run exited with 1/,
      )

      expect(runtime.readState().count).toBe(0)
      expect(readFakeState(project).issues[0].state).toBe("OPEN")
      expect(hasLockFile(project)).toBe(false)
      expect(logs.join("\n")).toContain("kilo run exited with 1")
      expect(kiloRuns(readFakeCalls(project))).toHaveLength(1)
    })
  })

  it("finishes a phase with an empty milestone without running kilo", async () => {
    const project = createIntegrationProject({
      config: {
        active: true,
        phases: [{ milestone: "MVP" }],
        prompt: "Do issue #{issue}",
      },
      state: { issues: [] },
    })

    await withProject(project, async () => {
      const { runtime } = createIntegrationRuntime(project)
      await expect(runtime.runLoop({ resetProgress: true })).resolves.toEqual({
        status: "done",
      })

      expect(runtime.readState().phaseIndex).toBe(1)
      expect(kiloRuns(readFakeCalls(project))).toHaveLength(0)
      expect(hasLockFile(project)).toBe(false)
    })
  })

  it("stops at maxIterations and resets the iteration counter", async () => {
    const project = createIntegrationProject({
      config: {
        active: true,
        prompt: "Do issue #{issue}",
        milestone: "MVP",
        branch: "feat/mvp",
        maxIterations: 1,
      },
      state: {
        issues: [
          {
            number: 5,
            title: "Add webhooks",
            url: "https://github.com/owner/repo/issues/5",
            state: "OPEN",
          },
        ],
      },
    })

    await withProject(project, async () => {
      const { runtime } = createIntegrationRuntime(project)
      await expect(runtime.runLoop({ resetProgress: true })).resolves.toEqual({
        status: "limit",
      })

      expect(runtime.readState().count).toBe(0)
      expect(readFakeState(project).issues[0].state).toBe("CLOSED")
      expect(kiloRuns(readFakeCalls(project))).toHaveLength(1)
      expect(hasLockFile(project)).toBe(false)
    })
  })

  it("refuses to start on a dirty working tree and releases the lock", async () => {
    const project = createIntegrationProject({
      config: {
        active: true,
        prompt: "Do issue #{issue}",
        milestone: "MVP",
        branch: "feat/mvp",
      },
      state: {
        issues: [
          {
            number: 5,
            title: "Add webhooks",
            url: "https://github.com/owner/repo/issues/5",
            state: "OPEN",
          },
        ],
      },
    })

    await withProject(project, async () => {
      writeFileSync(join(project.directory, "README.md"), "dirty change\n", "utf8")
      const { runtime } = createIntegrationRuntime(project)

      await expect(runtime.runLoop({ resetProgress: true })).rejects.toThrow(
        /незакоммиченные изменения/,
      )
      expect(kiloRuns(readFakeCalls(project))).toHaveLength(0)
      expect(readFakeState(project).issues[0].state).toBe("OPEN")
      expect(hasLockFile(project)).toBe(false)
    })
  })

  it("recovers from a stale lock and completes the step", async () => {
    const project = createIntegrationProject({
      config: {
        active: true,
        prompt: "Do issue #{issue}",
        milestone: "MVP",
        branch: "feat/mvp",
        lockTtlMinutes: 1,
      },
      state: {
        issues: [
          {
            number: 5,
            title: "Add webhooks",
            url: "https://github.com/owner/repo/issues/5",
            state: "OPEN",
          },
        ],
      },
    })

    await withProject(project, async () => {
      writeFileSync(
        lockPath(project),
        JSON.stringify({
          pid: 999999,
          hostname: "ralph-test-host",
          startedAt: "2020-01-01T00:00:00.000Z",
        }),
        "utf8",
      )
      const { runtime, logs } = createIntegrationRuntime(project)
      await expect(runtime.runLoop({ once: true, resetProgress: true })).resolves.toEqual({
        status: "once",
      })

      expect(logs.join("\n")).not.toContain("locked")
      expect(runtime.readState().count).toBe(1)
      expect(readFakeState(project).issues[0].state).toBe("CLOSED")
      expect(hasLockFile(project)).toBe(false)
    })
  })

  it("reuses an existing approved PR instead of creating a duplicate", async () => {
    const project = createIntegrationProject({
      config: {
        active: true,
        phases: [{ milestone: "MVP", branch: "feat/mvp", finalizeEnabled: false }],
        prompt: "Do issue #{issue}",
      },
      state: {
        issues: [],
        prs: [
          {
            number: 9,
            url: "https://github.com/owner/repo/pull/9",
            state: "OPEN",
            head: "feat/mvp",
            headRefOid: "abc123",
            reviews: [
              {
                body: "RALPH_REVIEW_VERDICT: APPROVE",
                state: "COMMENTED",
                submittedAt: "2026-01-01T00:00:00.000Z",
                commit: { oid: "abc123" },
              },
            ],
          },
        ],
      },
    })

    await withProject(project, async () => {
      const { runtime } = createIntegrationRuntime(project)
      await expect(runtime.runLoop({ resetProgress: true })).resolves.toEqual({
        status: "done",
      })

      expect(runtime.readState().phaseIndex).toBe(1)
      expect(kiloRuns(readFakeCalls(project))).toHaveLength(0)
      const ghCalls = readFakeCalls(project).filter((call) => call.bin === "gh")
      expect(ghCalls.some((call) => call.args[0] === "pr" && call.args[1] === "list")).toBe(true)
      expect(hasLockFile(project)).toBe(false)
    })
  })
})
