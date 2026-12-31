import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { quoteForShell, resolveExecutable } from "./exec.js"
import type { Config, ExecFile, Logger } from "./types.js"

export { quoteForShell }

export const DEFAULT_MAX_REPEATED_TOOL_CALLS = 4
export const DEFAULT_KILO_RUN_TIMEOUT_MS = 60 * 60 * 1000

export type SpawnOptions = {
  cwd?: string
  stdio?: "inherit" | "ignore" | "pipe" | Array<"ignore" | "pipe" | number | null>
  env?: NodeJS.ProcessEnv
  windowsHide?: boolean
  shell?: boolean
}

export type ChildProcessLike = {
  pid?: number
  stdout?: NodeJS.ReadableStream | null
  stderr?: NodeJS.ReadableStream | null
  on: (event: string, listener: (...args: any[]) => void) => unknown
  kill: () => boolean
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcessLike

export type KiloRunOptions = {
  json?: boolean
  detectLoop?: boolean
  timeoutMs?: number
}

export type Kilo = {
  resolveKilo: () => Promise<string | null>
  runKilo: (
    prompt: string,
    config: Config,
    model?: string,
    options?: KiloRunOptions,
  ) => Promise<void>
}

export type KiloOptions = {
  directory: string
  env: NodeJS.ProcessEnv
  logger: Logger
  execFile: ExecFile
  spawn: SpawnFn
  platform: NodeJS.Platform
  homeDir: string
  readDir?: (path: string) => string[]
  exists?: (path: string) => boolean
}

function versionOf(directory: string): number {
  const match = directory.match(/kilo-code-(\d+)\.(\d+)\.(\d+)/)
  if (!match) return 0
  return Number(match[1]) * 1e6 + Number(match[2]) * 1e3 + Number(match[3])
}

function truncate(value: unknown, limit: number): string {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
  return text.length > limit ? `${text.slice(0, limit)}...` : text
}

export function createKilo(options: KiloOptions): Kilo {
  const { directory, env, logger, execFile, spawn, platform, homeDir } = options
  const readDir = options.readDir ?? ((path: string) => readdirSync(path))
  const exists = options.exists ?? ((path: string) => existsSync(path))
  let cachedKiloBin: string | null = null

  function logKiloEvent(event: Record<string, unknown>): void {
    const part = (event.part ?? {}) as Record<string, unknown>
    if (event.type === "tool_use") {
      const input = ((part.state as Record<string, unknown> | undefined)?.input ?? {}) as Record<
        string,
        unknown
      >
      const detail = input.command ?? input.description ?? JSON.stringify(input)
      logger.log(`  🔧 ${String(part.tool ?? "tool")}: ${truncate(detail, 300)}`)
      return
    }
    if (event.type === "text" && typeof part.text === "string" && part.text) {
      logger.log(`  💬 ${truncate(part.text, 500)}`)
      return
    }
    if (event.type === "error") {
      const error = (event.error ?? {}) as Record<string, unknown>
      const data = (error.data ?? {}) as Record<string, unknown>
      logger.log(`  💥 ${truncate(data.message ?? error.name ?? JSON.stringify(error), 500)}`)
    }
  }

  async function resolveKilo(): Promise<string | null> {
    if (cachedKiloBin) return cachedKiloBin
    if (env.KILO_BIN) return (cachedKiloBin = env.KILO_BIN)

    const probes =
      platform === "win32" ? ["kilo", "kilo.cmd", "kilo.bat", "kilo.exe"] : ["kilo"]
    for (const probe of probes) {
      try {
        await execFile(probe, ["--version"], { timeout: 10000, env })
        return (cachedKiloBin = resolveExecutable(probe, env, platform).command)
      } catch {
        // not on PATH, try the next name
      }
    }

    const roots = [
      join(homeDir, ".vscode", "extensions"),
      join(homeDir, ".vscode-insiders", "extensions"),
      join(homeDir, ".vscode-server", "extensions"),
      join(homeDir, ".vscode-server-insiders", "extensions"),
    ]
    const binary = platform === "win32" ? "kilo.exe" : "kilo"
    const candidates: string[] = []

    for (const root of roots) {
      let entries: string[] = []
      try {
        entries = readDir(root)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.startsWith("kilocode.kilo-code-")) continue
        const candidate = join(root, entry, "bin", binary)
        if (exists(candidate)) candidates.push(candidate)
      }
    }

    candidates.sort((a, b) => versionOf(a) - versionOf(b))
    if (candidates.length === 0) return null
    return (cachedKiloBin = candidates[candidates.length - 1])
  }

  async function runKilo(
    prompt: string,
    config: Config,
    model?: string,
    runOptions: KiloRunOptions = {},
  ): Promise<void> {
    const { json = false, detectLoop = false, timeoutMs = DEFAULT_KILO_RUN_TIMEOUT_MS } =
      runOptions
    const bin = await resolveKilo()
    if (!bin) throw new Error("kilo CLI не найден: установите CLI или задайте KILO_BIN")

    const args = ["run", prompt, "--dir", directory]
    if (model) args.push("--model", model)
    if (config.agent) args.push("--agent", config.agent)
    if (config.autoApprove === true) args.push("--auto")
    if (json) args.push("--format", "json")

    logger.log(`→ kilo run${model ? ` (${model})` : ""}: ${prompt}`)

    const useShell = platform === "win32" && /\.(cmd|bat)$/i.test(bin)
    const command = useShell ? [bin, ...args].map(quoteForShell).join(" ") : bin
    const commandArgs = useShell ? [] : args

    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(command, commandArgs, {
        cwd: directory,
        stdio: ["ignore", "pipe", "pipe"],
        shell: useShell,
        env: { ...env, KILO_RALPH_CHILD: "1" },
        windowsHide: true,
      })

      let settled = false
      let aborted: string | null = null
      let timer: NodeJS.Timeout | null = null
      const recentToolCalls: string[] = []

      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        callback()
      }

      const abort = (reason: string): void => {
        if (aborted) return
        aborted = reason
        if (platform === "win32" && child.pid) {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          })
        }
        child.kill()
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => abort(`превышен таймаут ${Math.round(timeoutMs / 1000)} с`), timeoutMs)
      }

      const attachRaw = (stream: NodeJS.ReadableStream): void => {
        const readable = stream as NodeJS.ReadableStream & { setEncoding?: (encoding: BufferEncoding) => void }
        readable.setEncoding?.("utf8")
        readable.on("data", (chunk: string | Buffer) => {
          logger.raw(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
        })
      }

      if (json) {
        if (child.stdout && child.stderr) {
          const stdout = createInterface({ input: child.stdout })
          stdout.on("line", (line) => {
            if (!line.trim()) return
            let event: Record<string, unknown>
            try {
              event = JSON.parse(line) as Record<string, unknown>
            } catch {
              logger.log(`  ${line}`)
              return
            }

            logKiloEvent(event)

            if (!detectLoop || event.type !== "tool_use") return
            const part = (event.part ?? {}) as Record<string, unknown>
            const state = (part.state ?? {}) as Record<string, unknown>
            const input = (state.input ?? {}) as Record<string, unknown>
            const signature = `${String(part.tool)}:${typeof input.command === "string" ? input.command : JSON.stringify(input)}`
            recentToolCalls.push(signature)
            const limit = config.maxRepeatedToolCalls ?? DEFAULT_MAX_REPEATED_TOOL_CALLS
            const repeats = recentToolCalls.filter((item) => item === signature).length
            if (repeats >= limit) {
              abort(`повторяющийся tool-call ${String(part.tool ?? "tool")} (${repeats} раза)`)
            }
          })

          const stderr = createInterface({ input: child.stderr })
          stderr.on("line", (line) => {
            if (line.trim()) logger.log(`  ${line}`)
          })
        }
      } else {
        if (child.stdout) attachRaw(child.stdout)
        if (child.stderr) attachRaw(child.stderr)
      }

      child.on("error", (error: Error) => finish(() => reject(error)))
      child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
        const result = code ?? (signal ? 1 : 0)
        if (aborted) {
          logger.log(`⛔ kilo run остановлен: ${aborted}`)
          finish(() => reject(new Error(`kilo run остановлен: ${aborted}`)))
          return
        }
        logger.log(`← kilo run exited with ${result}`)
        if (result === 0) finish(() => resolve(result))
        else finish(() => reject(new Error(`kilo run exited with ${result}`)))
      })
    })

    if (exitCode !== 0) throw new Error(`kilo run exited with ${exitCode}`)
  }

  return { resolveKilo, runKilo }
}
