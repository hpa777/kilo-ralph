import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { quoteForShell, resolveExecutable } from "../../src/core/exec"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ralph-exec-"))
}

describe("quoteForShell", () => {
  it("quotes shell-sensitive arguments and leaves simple ones intact", () => {
    expect(quoteForShell("plain")).toBe("plain")
    expect(quoteForShell("with space")).toBe('"with space"')
    expect(quoteForShell('say "hi"')).toBe('"say ""hi"""')
    expect(quoteForShell("a&b|c<d>e^f")).toBe('"a&b|c<d>e^f"')
  })
})

describe("resolveExecutable", () => {
  it("resolves an executable from PATH", () => {
    const bin = tempDir()
    try {
      const name = process.platform === "win32" ? "fake.cmd" : "fake-cli"
      const file = join(bin, name)
      writeFileSync(file, "", "utf8")
      const env =
        process.platform === "win32"
          ? { PATH: bin, PATHEXT: ".CMD" }
          : { PATH: `${bin}:/usr/bin` }

      const resolved = resolveExecutable(name.replace(/\.cmd$/, ""), env)
      expect(resolved).toEqual({
        command: file,
        shell: process.platform === "win32",
      })
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it("returns direct paths and missing commands unchanged", () => {
    const direct = process.platform === "win32" ? "C:\\tools\\cli.exe" : "/abs/tool"
    expect(resolveExecutable(direct, {}, process.platform)).toEqual({
      command: direct,
      shell: false,
    })
    expect(resolveExecutable("missing", {}, process.platform)).toEqual({
      command: "missing",
      shell: false,
    })
  })

  it("supports Path spelling for PATH", () => {
    const bin = tempDir()
    try {
      const name = process.platform === "win32" ? "fake.cmd" : "fake-cli"
      const file = join(bin, name)
      writeFileSync(file, "", "utf8")
      const env =
        process.platform === "win32"
          ? { Path: `;${bin}`, PATHEXT: ".CMD" }
          : { Path: `:${bin}:/usr/bin` }
      expect(resolveExecutable(name.replace(/\.cmd$/, ""), env)).toMatchObject({
        command: file,
      })
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it("marks .cmd/.bat commands for the Windows shell even without a resolved path", () => {
    expect(resolveExecutable("missing.cmd", {}, "win32")).toEqual({
      command: "missing.cmd",
      shell: true,
    })
    expect(resolveExecutable("missing.bat", {}, "win32")).toEqual({
      command: "missing.bat",
      shell: true,
    })
  })

  it.runIf(process.platform === "win32")(
    "resolves Windows shims through PATHEXT and finds .exe files",
    () => {
      const bin = tempDir()
      try {
        const cmd = join(bin, "gh.cmd")
        const exe = join(bin, "tool.exe")
        writeFileSync(cmd, "@echo off\r\n", "utf8")
        writeFileSync(exe, "", "utf8")
        const env = { PATH: bin, PATHEXT: ".COM;.EXE;.CMD;.BAT" }

        expect(resolveExecutable("gh", env, "win32")).toEqual({
          command: cmd,
          shell: true,
        })
        expect(resolveExecutable("tool", env, "win32")).toEqual({
          command: exe,
          shell: false,
        })
      } finally {
        rmSync(bin, { recursive: true, force: true })
      }
    },
  )

  it.runIf(process.platform !== "win32")(
    "resolves POSIX paths and leaves missing commands unchanged",
    () => {
      const bin = tempDir()
      try {
        const file = join(bin, "fake-cli")
        writeFileSync(file, "#!/bin/sh\n", "utf8")
        const env = { PATH: `::${bin}:/usr/bin` }
        expect(resolveExecutable("fake-cli", env, "linux")).toEqual({
          command: file,
          shell: false,
        })
        expect(resolveExecutable("dir/tool", env, "linux")).toEqual({
          command: "dir/tool",
          shell: false,
        })
      } finally {
        rmSync(bin, { recursive: true, force: true })
      }
    },
  )
})
