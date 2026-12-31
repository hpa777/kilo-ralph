import { EventEmitter } from "node:events"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { describe, expect, it } from "vitest"
import {
  createKilo,
  quoteForShell,
  type ChildProcessLike,
  type KiloOptions,
  type SpawnFn,
  type SpawnOptions,
} from "../../src/core/kilo"
import type { ExecFile, Logger } from "../../src/core/types"

class FakeChild extends EventEmitter {
  pid = 4321
  stdout: PassThrough | null = new PassThrough()
  stderr: PassThrough | null = new PassThrough()
  killed = false

  kill(): boolean {
    this.killed = true
    this.emit("exit", null, "SIGTERM")
    return true
  }
}

function makeSpawn(onSpawn?: (child: FakeChild) => void) {
  const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = []
  const spawn: SpawnFn = (command, args, options) => {
    const child = new FakeChild()
    calls.push({ command, args, options })
    onSpawn?.(child)
    setTimeout(() => {
      if (!child.killed) child.emit("exit", 0, null)
    }, 5)
    return child as unknown as ChildProcessLike
  }
  return { spawn, calls }
}

function makeKilo(overrides: {
  env?: NodeJS.ProcessEnv
  execFile?: ExecFile
  spawn?: SpawnFn
  platform?: NodeJS.Platform
  homeDir?: string
  readDir?: (path: string) => string[]
  exists?: (path: string) => boolean
  directory?: string
}) {
  const logs: string[] = []
  const raws: string[] = []
  const logger: Logger = {
    log: (message) => logs.push(message),
    raw: (text) => raws.push(text),
  }
  const options: KiloOptions = {
    directory: overrides.directory ?? "/tmp/project",
    env: overrides.env ?? {},
    logger,
    execFile: overrides.execFile ?? (async () => ""),
    spawn: overrides.spawn ?? makeSpawn().spawn,
    platform: overrides.platform ?? "linux",
    homeDir: overrides.homeDir ?? "/home/dev",
    readDir: overrides.readDir,
    exists: overrides.exists,
  }
  return { kilo: createKilo(options), logs, raws }
}

describe("quoteForShell", () => {
  it("quotes only arguments with shell-sensitive characters", () => {
    expect(quoteForShell("abc")).toBe("abc")
    expect(quoteForShell("a b")).toBe('"a b"')
    expect(quoteForShell('a"b')).toBe('"a""b"')
    expect(quoteForShell("a&b")).toBe('"a&b"')
    expect(quoteForShell("a|b")).toBe('"a|b"')
  })
})

describe("resolveKilo", () => {
  it("prefers KILO_BIN without probing", async () => {
    const calls: string[][] = []
    const { kilo } = makeKilo({
      env: { KILO_BIN: "C:\\tools\\kilo.exe" },
      execFile: async (command, args) => {
        calls.push([command, ...args])
        return ""
      },
    })

    await expect(kilo.resolveKilo()).resolves.toBe("C:\\tools\\kilo.exe")
    expect(calls).toHaveLength(0)
  })

  it("uses kilo from PATH after a successful version probe", async () => {
    const calls: Array<{ command: string; args: string[]; cwd?: string }> = []
    const { kilo } = makeKilo({
      execFile: async (command, args, options) => {
        calls.push({ command, args, cwd: options?.cwd, timeout: options?.timeout } as never)
        return "1.2.3"
      },
      readDir: () => {
        throw new Error("extensions should not be scanned")
      },
    })

    await expect(kilo.resolveKilo()).resolves.toBe("kilo")
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe("kilo")
    expect(calls[0].args).toEqual(["--version"])
  })

  it("falls back to kilo.cmd on Windows PATH", async () => {
    const probed: string[] = []
    const { kilo } = makeKilo({
      platform: "win32",
      execFile: async (command) => {
        probed.push(command)
        if (command === "kilo.cmd") return "1.2.3"
        throw new Error("not found")
      },
    })

    await expect(kilo.resolveKilo()).resolves.toBe("kilo.cmd")
    expect(probed).toEqual(["kilo", "kilo.cmd"])
  })

  it("finds the newest VS Code extension binary and caches it", async () => {
    const home = "/home/dev"
    const vscodeRoot = join(home, ".vscode", "extensions")
    const insidersRoot = join(home, ".vscode-insiders", "extensions")
    const expected = join(vscodeRoot, "kilocode.kilo-code-2.10.0", "bin", "kilo")
    const { kilo } = makeKilo({
      homeDir: home,
      execFile: async () => {
        throw new Error("not on PATH")
      },
      readDir: (path) => {
        if (path === vscodeRoot) {
          return [
            "kilocode.kilo-code-1.2.3",
            "kilocode.kilo-code-2.10.0",
            "kilocode.kilo-code-2.9.9",
            "other.extension-1.0.0",
          ]
        }
        if (path === insidersRoot) throw new Error("missing")
        return []
      },
      exists: (path) =>
        [
          join(vscodeRoot, "kilocode.kilo-code-1.2.3", "bin", "kilo"),
          join(vscodeRoot, "kilocode.kilo-code-2.10.0", "bin", "kilo"),
          join(vscodeRoot, "kilocode.kilo-code-2.9.9", "bin", "kilo"),
        ].includes(path),
    })

    await expect(kilo.resolveKilo()).resolves.toBe(expected)
    await expect(kilo.resolveKilo()).resolves.toBe(expected)
  })

  it("finds kilo in VS Code Server extensions", async () => {
    const home = "/home/dev"
    const serverRoot = join(home, ".vscode-server", "extensions")
    const expected = join(serverRoot, "kilocode.kilo-code-3.1.0", "bin", "kilo")
    const { kilo } = makeKilo({
      homeDir: home,
      execFile: async () => {
        throw new Error("not on PATH")
      },
      readDir: (path) => {
        if (path === serverRoot) return ["kilocode.kilo-code-3.1.0"]
        throw new Error("missing")
      },
      exists: (path) => path === expected,
    })

    await expect(kilo.resolveKilo()).resolves.toBe(expected)
  })

  it("probes kilo.bat and kilo.exe on Windows PATH", async () => {
    const probed: string[] = []
    const { kilo } = makeKilo({
      platform: "win32",
      execFile: async (command) => {
        probed.push(command)
        if (command === "kilo.bat") return "1.2.3"
        throw new Error("not found")
      },
    })

    await expect(kilo.resolveKilo()).resolves.toBe("kilo.bat")
    expect(probed).toEqual(["kilo", "kilo.cmd", "kilo.bat"])
  })

  it("returns null when kilo cannot be found", async () => {
    const { kilo } = makeKilo({
      execFile: async () => {
        throw new Error("not found")
      },
      readDir: () => [],
    })

    await expect(kilo.resolveKilo()).resolves.toBeNull()
  })
})

describe("runKilo", () => {
  it("builds args and passes KILO_RALPH_CHILD=1", async () => {
    const { spawn, calls } = makeSpawn()
    const { kilo, logs } = makeKilo({
      env: { KILO_BIN: "/bin/kilo", EXTRA: "1" },
      spawn,
      directory: "/tmp/project",
    })

    await kilo.runKilo("do it", { agent: "code", autoApprove: true }, "model-x")

    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe("/bin/kilo")
    expect(calls[0].args).toEqual([
      "run",
      "do it",
      "--dir",
      "/tmp/project",
      "--model",
      "model-x",
      "--agent",
      "code",
      "--auto",
    ])
    expect(calls[0].options.cwd).toBe("/tmp/project")
    expect(calls[0].options.shell).toBe(false)
    expect(calls[0].options.windowsHide).toBe(true)
    expect(calls[0].options.env).toMatchObject({
      KILO_RALPH_CHILD: "1",
      EXTRA: "1",
    })
    expect(logs).toContain("→ kilo run (model-x): do it")
    expect(logs).toContain("← kilo run exited with 0")
  })

  it("omits --auto and --model when not set", async () => {
    const { spawn, calls } = makeSpawn()
    const { kilo } = makeKilo({ env: { KILO_BIN: "/bin/kilo" }, spawn })

    await kilo.runKilo("prompt", {})

    expect(calls[0].args).toEqual(["run", "prompt", "--dir", "/tmp/project"])
    expect(calls[0].options.env?.KILO_RALPH_CHILD).toBe("1")
  })

  it("streams non-JSON output through logger.raw", async () => {
    const { spawn } = makeSpawn((child) => {
      child.stdout?.write("plain output\n")
    })
    const { kilo, raws } = makeKilo({ env: { KILO_BIN: "/bin/kilo" }, spawn })

    await kilo.runKilo("prompt", {})

    expect(raws.join("")).toContain("plain output")
  })

  it("logs JSON events and passes --format json", async () => {
    const events = [
      { type: "tool_use", part: { tool: "bash", state: { input: { command: "ls" } } } },
      { type: "text", part: { text: "hello world" } },
      { type: "error", error: { data: { message: "boom" } } },
    ]
    const { spawn, calls } = makeSpawn((child) => {
      for (const event of events) child.stdout?.write(`${JSON.stringify(event)}\n`)
      child.stdout?.write("not json\n")
    })
    const { kilo, logs } = makeKilo({ env: { KILO_BIN: "/bin/kilo" }, spawn })

    await kilo.runKilo("prompt", { autoApprove: true }, undefined, { json: true })

    expect(calls[0].args).toEqual([
      "run",
      "prompt",
      "--dir",
      "/tmp/project",
      "--auto",
      "--format",
      "json",
    ])
    expect(logs).toContain("  🔧 bash: ls")
    expect(logs).toContain("  💬 hello world")
    expect(logs).toContain("  💥 boom")
    expect(logs).toContain("  not json")
  })

  it("runs .cmd binaries through the Windows shell with quoted args", async () => {
    const { spawn, calls } = makeSpawn()
    const { kilo } = makeKilo({
      platform: "win32",
      env: { KILO_BIN: "C:\\Program Files\\kilo.cmd" },
      spawn,
      directory: "C:\\proj",
    })

    await kilo.runKilo("do it", { autoApprove: false })

    expect(calls[0].command).toBe(
      '"C:\\Program Files\\kilo.cmd" run "do it" --dir C:\\proj',
    )
    expect(calls[0].args).toEqual([])
    expect(calls[0].options.shell).toBe(true)
  })

  it("aborts repeated tool calls in loop-detect mode", async () => {
    const event = { type: "tool_use", part: { tool: "bash", state: { input: { command: "ls" } } } }
    const { spawn } = makeSpawn((child) => {
      const line = `${JSON.stringify(event)}\n`
      for (let index = 0; index < 4; index++) child.stdout?.write(line)
    })
    const { kilo, logs } = makeKilo({ env: { KILO_BIN: "/bin/kilo" }, spawn })

    await expect(
      kilo.runKilo("prompt", { maxRepeatedToolCalls: 4 }, undefined, {
        json: true,
        detectLoop: true,
      }),
    ).rejects.toThrow("kilo run остановлен: повторяющийся tool-call bash (4 раза)")
    expect(logs).toContain("⛔ kilo run остановлен: повторяющийся tool-call bash (4 раза)")
  })

  it("logs JSON event fallbacks for descriptions, empty text and named errors", async () => {
    const longText = "x".repeat(600)
    const events = [
      { type: "tool_use", part: { tool: "edit", state: { input: { description: "change file" } } } },
      { type: "tool_use", part: { tool: "read", state: { input: {} } } },
      { type: "text", part: { text: "" } },
      { type: "text", part: { text: longText } },
      { type: "error", error: { name: "ProviderError" } },
      { type: "error", error: {} },
      { type: "other", part: {} },
    ]
    const { spawn } = makeSpawn((child) => {
      for (const event of events) child.stdout?.write(`${JSON.stringify(event)}\n`)
    })
    const { kilo, logs } = makeKilo({ env: { KILO_BIN: "/bin/kilo" }, spawn })

    await kilo.runKilo("prompt", {}, undefined, { json: true })

    expect(logs).toContain("  🔧 edit: change file")
    expect(logs).toContain("  🔧 read: {}")
    expect(logs).toContain(`  💬 ${"x".repeat(500)}...`)
    expect(logs).toContain("  💥 ProviderError")
    expect(logs.some((line) => line.startsWith("  💥 {"))).toBe(true)
  })

  it("aborts a stalled run on timeout", async () => {
    const spawn: SpawnFn = () => {
      const child = new FakeChild()
      return child as unknown as ChildProcessLike
    }
    const { kilo, logs } = makeKilo({ env: { KILO_BIN: "/bin/kilo" }, spawn })

    await expect(
      kilo.runKilo("prompt", {}, undefined, { timeoutMs: 20 }),
    ).rejects.toThrow("kilo run остановлен: превышен таймаут")
    expect(logs.some((line) => line.includes("превышен таймаут"))).toBe(true)
  })

  it("kills the child process tree on Windows timeout", async () => {
    const calls: string[] = []
    const spawn: SpawnFn = (command, args) => {
      calls.push(`${command} ${args.join(" ")}`)
      const child = new FakeChild()
      return child as unknown as ChildProcessLike
    }
    const { kilo } = makeKilo({
      platform: "win32",
      env: { KILO_BIN: "C:\\tools\\kilo.exe" },
      spawn,
    })

    await expect(
      kilo.runKilo("prompt", {}, undefined, { timeoutMs: 20 }),
    ).rejects.toThrow("превышен таймаут")
    expect(calls.some((call) => call.startsWith("taskkill /pid 4321 /T /F"))).toBe(true)
  })

  it("applies the default repeated tool-call limit", async () => {
    const event = { type: "tool_use", part: { tool: "bash", state: { input: { command: "ls" } } } }
    const { spawn } = makeSpawn((child) => {
      for (let index = 0; index < 4; index++) {
        child.stdout?.write(`${JSON.stringify(event)}\n`)
      }
    })
    const { kilo } = makeKilo({ env: { KILO_BIN: "/bin/kilo" }, spawn })

    await expect(
      kilo.runKilo("prompt", {}, undefined, { json: true, detectLoop: true }),
    ).rejects.toThrow("повторяющийся tool-call bash (4 раза)")
  })

  it("rejects when the binary is missing", async () => {
    const { kilo } = makeKilo({
      execFile: async () => {
        throw new Error("not found")
      },
      readDir: () => [],
    })

    await expect(kilo.runKilo("prompt", {})).rejects.toThrow(
      "kilo CLI не найден: установите CLI или задайте KILO_BIN",
    )
  })
})
