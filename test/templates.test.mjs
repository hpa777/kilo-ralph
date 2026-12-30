import { describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

function readJson(file) {
  return JSON.parse(readFileSync(join(root, file), "utf8").replace(/^\uFEFF/, ""))
}

describe("templates", () => {
  it("example config is valid and disabled by default", () => {
    const config = readJson("templates/ralph.config.example.json")
    expect(config.active).toBe(false)
    expect(Array.isArray(config.phases) || typeof config.milestone === "string").toBe(true)
    expect(config).toHaveProperty("reviewPrompt")
    expect(config).toHaveProperty("fixEnabled")
    expect(config).toHaveProperty("finalizeEnabled")
    expect(config).toHaveProperty("telegramEnabled")
    expect(config.autoApprove).toBe(false)
  })

  it("agent template documents issue workflow and UTF-8 rules", () => {
    const text = readFileSync(join(root, "templates", "ralph.md"), "utf8")
    expect(text).toMatch(/Issues/)
    expect(text).toMatch(/ветк/i)
    expect(text).toMatch(/UTF-8/)
  })

  it("ships skills and commands for other projects", () => {
    for (const skill of ["prd", "plan", "issues"]) {
      expect(existsSync(join(root, "skills", skill, "SKILL.md"))).toBe(true)
    }
    expect(existsSync(join(root, "commands", "research.md"))).toBe(true)
  })

  it("package exposes a Kilo plugin and CLI binary", () => {
    const pkg = readJson("package.json")
    expect(typeof pkg.exports["."].import).toBe("string")
    expect(typeof pkg.bin["kilo-ralph"]).toBe("string")
    expect(pkg.type).toBe("module")
  })
})
