import type { Config, ExecFile, Logger, Phase } from "./types.js"

export type Git = {
  currentBranch: () => Promise<string>
  status: () => Promise<string>
  isDirty: () => Promise<boolean>
  refExists: (ref: string) => Promise<boolean>
  checkout: (branch: string) => Promise<void>
  createBranch: (branch: string) => Promise<void>
  headSha: () => Promise<string>
  remoteHeadSha: (branch: string) => Promise<string>
}

export function createGit(directory: string, execFile: ExecFile): Git {
  const run = (args: string[]) => execFile("git", args, { cwd: directory })

  async function status(): Promise<string> {
    return (await run(["status", "--porcelain", "--untracked-files=no"])).trim()
  }

  return {
    async currentBranch(): Promise<string> {
      return (await run(["rev-parse", "--abbrev-ref", "HEAD"])).trim()
    },
    status,
    async isDirty(): Promise<boolean> {
      return (await status()) !== ""
    },
    async refExists(ref: string): Promise<boolean> {
      try {
        await run(["rev-parse", "--verify", "--quiet", ref])
        return true
      } catch {
        return false
      }
    },
    async checkout(branch: string): Promise<void> {
      await run(["checkout", branch])
    },
    async createBranch(branch: string): Promise<void> {
      await run(["checkout", "-b", branch])
    },
    async headSha(): Promise<string> {
      return (await run(["rev-parse", "HEAD"])).trim()
    },
    async remoteHeadSha(branch: string): Promise<string> {
      const line = (await run(["ls-remote", "--heads", "origin", branch])).trim()
      return line.split(/\s+/)[0] ?? ""
    },
  }
}

export async function ensureBranch(
  git: Git,
  phase: Phase,
  config: Config,
  logger: Logger,
): Promise<void> {
  if (config.switchBranch === false || !phase.branch) return

  const branch = phase.branch
  const current = await git.currentBranch()
  if (current === branch) return

  const dirty = await git.status()
  if (dirty) {
    throw new Error(`нельзя переключиться на ${branch}: есть незакоммиченные изменения`)
  }

  if (
    (await git.refExists(`refs/heads/${branch}`)) ||
    (await git.refExists(`refs/remotes/origin/${branch}`))
  ) {
    await git.checkout(branch)
  } else {
    await git.createBranch(branch)
  }
  logger.log(`🌿 Переключено на ветку ${branch}`)
}
