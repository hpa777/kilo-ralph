import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  createLogger,
  LOG_REDACTED,
  redactSecrets,
  secretsFromEnv,
} from "../../src/core/logger"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ralph-logger-"))
}

describe("logger redaction", () => {
  it("redacts env secrets and common credential patterns", () => {
    const text = redactSecrets(
      [
        "secret=super-secret-value",
        "telegram 123456:ABCdefGHIjklMNOpqrSTUvwxYZ1234567890",
        "github ghp_abcdefghijklmnopqrstuvwxyz1234567890",
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature",
        "https://user:password@example.com/repo",
      ].join("\n"),
      ["super-secret-value"],
    )
    expect(text).not.toContain("super-secret-value")
    expect(text).not.toContain("123456:ABCdef")
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz")
    expect(text).not.toContain("eyJhbGciOiJIUzI1NiJ9")
    expect(text).not.toContain("password@")
    expect(text).toContain(LOG_REDACTED)
  })

  it("redacts console output, raw output and the log file", () => {
    const dir = tempDir()
    try {
      const lines: string[] = []
      const raws: string[] = []
      const logger = createLogger({
        directory: dir,
        secrets: ["top-secret-token"],
        writeLine: (line) => lines.push(line),
        writeRaw: (text) => raws.push(text),
      })
      logger.log("using top-secret-token")
      logger.raw("raw top-secret-token\n")

      expect(lines.join("\n")).not.toContain("top-secret-token")
      expect(raws.join("")).not.toContain("top-secret-token")
      const file = readFileSync(join(dir, ".agents", "ralph.log"), "utf8")
      expect(file).not.toContain("top-secret-token")
      expect(file).toContain(LOG_REDACTED)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("extracts secrets from the environment", () => {
    expect(
      secretsFromEnv({
        TELEGRAM_BOT_TOKEN: "123456:abcdef",
        TELEGRAM_CHAT_ID: "-100500",
        GITHUB_TOKEN: "ghp_secret",
        GH_TOKEN: "x",
        OTHER: "ignored",
      }),
    ).toEqual(["123456:abcdef", "-100500", "ghp_secret"])
  })
})

describe("logger size limit", () => {
  it("keeps the log file bounded and preserves recent lines", () => {
    const dir = tempDir()
    try {
      const maxBytes = 220
      const logger = createLogger({ directory: dir, maxBytes })
      for (let index = 0; index < 40; index++) {
        logger.log(`line-${String(index).padStart(3, "0")} ${"x".repeat(40)}`)
      }
      const file = join(dir, ".agents", "ralph.log")
      expect(statSync(file).size).toBeLessThanOrEqual(maxBytes)
      const text = readFileSync(file, "utf8")
      expect(text).toContain("line-039")
      expect(text).not.toContain("line-000")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
