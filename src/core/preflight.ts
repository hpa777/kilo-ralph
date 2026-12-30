import type { Kilo } from "./kilo.js"
import type { ExecFile, Logger } from "./types.js"

export type PreflightCheckName = "git" | "gh" | "gh-auth" | "kilo"

export type PreflightCheck = {
  name: PreflightCheckName
  ok: boolean
  detail: string
}

export type PreflightResult = {
  ok: boolean
  checks: PreflightCheck[]
  failures: string[]
}

export type PreflightOptions = {
  directory: string
  execFile: ExecFile
  kilo: Pick<Kilo, "resolveKilo">
  logger?: Logger
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split(/\r?\n/)[0] ?? message
}

export async function runPreflight(options: PreflightOptions): Promise<PreflightResult> {
  const { directory, execFile, kilo } = options
  const checks: PreflightCheck[] = []

  const record = (name: PreflightCheckName, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail })
  }

  try {
    await execFile("git", ["--version"], { cwd: directory })
    record("git", true, "git доступен")
  } catch (error) {
    record("git", false, `git недоступен: ${errorMessage(error)}`)
  }

  let ghAvailable = false
  try {
    await execFile("gh", ["--version"], { cwd: directory })
    ghAvailable = true
    record("gh", true, "gh доступен")
  } catch (error) {
    record("gh", false, `gh CLI недоступен: ${errorMessage(error)}`)
  }

  if (ghAvailable) {
    try {
      await execFile("gh", ["auth", "status"], { cwd: directory })
      record("gh-auth", true, "gh авторизован")
    } catch (error) {
      record(
        "gh-auth",
        false,
        `gh не авторизован: выполните gh auth login (${errorMessage(error)})`,
      )
    }
  } else {
    record("gh-auth", false, "gh не авторизован: выполните gh auth login")
  }

  try {
    const bin = await kilo.resolveKilo()
    if (bin) {
      record("kilo", true, `kilo найден: ${bin}`)
    } else {
      record("kilo", false, "kilo CLI не найден: установите CLI или задайте KILO_BIN")
    }
  } catch (error) {
    record("kilo", false, `kilo CLI недоступен: ${errorMessage(error)}`)
  }

  const failures = checks.filter((check) => !check.ok).map((check) => check.detail)
  return { ok: failures.length === 0, checks, failures }
}
