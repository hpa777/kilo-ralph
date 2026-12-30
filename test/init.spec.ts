import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { runInit } from "../src/init"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ralph-init-"))
}

describe("runInit", () => {
  it("creates .agents config, agent rules and gitignore entries", () => {
    const dir = tempDir()
    try {
      const result = runInit({ directory: dir })
      expect(result.ok).toBe(true)
      expect(result.errors).toEqual([])
      expect(result.files.map((file) => file.status)).toEqual(["created", "created"])
      expect(result.gitignore).toBe("updated")

      const configFile = join(dir, ".agents", "ralph.config.json")
      const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
      expect(config.active).toBe(false)
      expect(config.configVersion).toBe(1)
      expect(existsSync(join(dir, ".agents", "ralph.md"))).toBe(true)

      const gitignore = readFileSync(join(dir, ".gitignore"), "utf8")
      expect(gitignore).toContain(".agents/ralph.iterations.json")
      expect(gitignore).toContain(".agents/ralph.lock")
      expect(gitignore).toContain(".agents/ralph.log")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not overwrite existing files without force and does not duplicate gitignore", () => {
    const dir = tempDir()
    try {
      runInit({ directory: dir })
      const configFile = join(dir, ".agents", "ralph.config.json")
      writeFileSync(configFile, JSON.stringify({ active: true, milestone: "custom" }))
      writeFileSync(join(dir, ".agents", "ralph.md"), "custom rules")

      const second = runInit({ directory: dir })
      expect(second.ok).toBe(true)
      expect(second.files.map((file) => file.status)).toEqual(["skipped", "skipped"])
      expect(second.gitignore).toBe("unchanged")
      expect(JSON.parse(readFileSync(configFile, "utf8"))).toEqual({
        active: true,
        milestone: "custom",
      })
      expect(readFileSync(join(dir, ".agents", "ralph.md"), "utf8")).toBe("custom rules")

      const forced = runInit({ directory: dir, force: true })
      expect(forced.files.map((file) => file.status)).toEqual(["overwritten", "overwritten"])
      const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
      expect(config.active).toBe(false)
      expect(Array.isArray(config.phases)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("skips gitignore with the gitignore option disabled", () => {
    const dir = tempDir()
    try {
      const result = runInit({ directory: dir, gitignore: false })
      expect(result.ok).toBe(true)
      expect(result.gitignore).toBe("skipped")
      expect(existsSync(join(dir, ".gitignore"))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("uses a custom template config and forces active to false", () => {
    const dir = tempDir()
    const templateDir = tempDir()
    try {
      const template = join(templateDir, "custom.json")
      writeFileSync(
        template,
        JSON.stringify({
          active: true,
          milestone: "Custom",
          branch: "feat/custom",
          prompt: "do {issue}",
        }),
      )

      const result = runInit({ directory: dir, templatePath: template })
      expect(result.ok).toBe(true)
      const config = JSON.parse(
        readFileSync(join(dir, ".agents", "ralph.config.json"), "utf8"),
      ) as Record<string, unknown>
      expect(config.active).toBe(false)
      expect(config.milestone).toBe("Custom")
      expect(config.branch).toBe("feat/custom")
      expect(config.configVersion).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(templateDir, { recursive: true, force: true })
    }
  })

  it("supports a template directory with config and agent rules", () => {
    const dir = tempDir()
    const templateDir = tempDir()
    try {
      writeFileSync(
        join(templateDir, "ralph.config.example.json"),
        JSON.stringify({ milestone: "Dir", prompt: "go" }),
      )
      writeFileSync(join(templateDir, "ralph.md"), "rules from template dir")

      const result = runInit({ directory: dir, templatePath: templateDir })
      expect(result.ok).toBe(true)
      expect(readFileSync(join(dir, ".agents", "ralph.md"), "utf8")).toBe(
        "rules from template dir",
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(templateDir, { recursive: true, force: true })
    }
  })

  it("reports invalid templates without writing files", () => {
    const dir = tempDir()
    const templateDir = tempDir()
    try {
      const broken = join(templateDir, "broken.json")
      writeFileSync(broken, "{ not json")
      const badJson = runInit({ directory: dir, templatePath: broken })
      expect(badJson.ok).toBe(false)
      expect(badJson.errors.join("\n")).toContain("некорректный JSON")
      expect(existsSync(join(dir, ".agents", "ralph.config.json"))).toBe(false)

      const badTypes = join(templateDir, "bad-types.json")
      writeFileSync(badTypes, JSON.stringify({ maxIterations: "ten" }))
      const invalid = runInit({ directory: dir, templatePath: badTypes })
      expect(invalid.ok).toBe(false)
      expect(invalid.errors.join("\n")).toContain("maxIterations")
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(templateDir, { recursive: true, force: true })
    }
  })

  it("respects a custom stateDir from the template", () => {
    const dir = tempDir()
    try {
      const result = runInit({ directory: dir })
      expect(result.ok).toBe(true)
      expect(existsSync(join(dir, ".agents", "ralph.config.json"))).toBe(true)

      const custom = tempDir()
      try {
        const customTemplate = join(custom, "template.json")
        writeFileSync(
          customTemplate,
          JSON.stringify({ stateDir: ".ralph", milestone: "M", prompt: "p" }),
        )
        const customResult = runInit({ directory: dir, templatePath: customTemplate, force: true })
        expect(customResult.ok).toBe(true)
        expect(existsSync(join(dir, ".ralph", "ralph.config.json"))).toBe(true)
        expect(existsSync(join(dir, ".ralph", "ralph.md"))).toBe(true)
        const gitignore = readFileSync(join(dir, ".gitignore"), "utf8")
        expect(gitignore).toContain(".ralph/ralph.iterations.json")
      } finally {
        rmSync(custom, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("adds a tsconfig exclude hint only when .kilo is not excluded", () => {
    const dir = tempDir()
    try {
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ include: ["src"] }))
      const first = runInit({ directory: dir })
      expect(first.hints.join("\n")).toContain("tsconfig.json")

      const secondDir = tempDir()
      try {
        writeFileSync(
          join(secondDir, "tsconfig.json"),
          JSON.stringify({ include: ["src"], exclude: ["node_modules", ".kilo"] }),
        )
        const second = runInit({ directory: secondDir })
        expect(second.hints.join("\n")).not.toContain("tsconfig.json")
      } finally {
        rmSync(secondDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports a missing project directory", () => {
    const dir = tempDir()
    rmSync(dir, { recursive: true, force: true })
    const result = runInit({ directory: dir })
    expect(result.ok).toBe(false)
    expect(result.errors.join("\n")).toContain("каталог проекта не найден")
  })

  it("fails when the template config is missing", () => {
    const dir = tempDir()
    const templateDir = tempDir()
    try {
      mkdirSync(join(templateDir, "empty"), { recursive: true })
      const missing = join(templateDir, "nope.json")
      const result = runInit({ directory: dir, templatePath: missing })
      expect(result.ok).toBe(false)
      expect(result.errors.join("\n")).toContain("не удалось прочитать шаблон")
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(templateDir, { recursive: true, force: true })
    }
  })
})
