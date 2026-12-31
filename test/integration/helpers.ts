import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { createLogger } from "../../src/core/logger"
import { createRuntime, nodeExecFile, type Runtime } from "../../src/core/loop"
import type { Config, ExecFile } from "../../src/core/types"

export type FakeIssue = {
  number: number
  title: string
  url: string
  state?: string
}

export type FakePullRequest = {
  number: number
  url: string
  state: string
  head: string
  headRefOid?: string
  reviews?: Array<{
    body: string
    state: string
    submittedAt: string
    commit?: { oid: string } | null
  }>
  comments?: Array<{ body: string; createdAt: string }>
}

export type FakeState = {
  milestoneTitle: string
  issues: FakeIssue[]
  prs: FakePullRequest[]
}

export type FakeCall = {
  bin: "gh" | "kilo"
  args: string[]
}

const FAKE_GH_SCRIPT = `const fs = require("node:fs")

const stateFile = process.env.KILO_RALPH_FAKE_STATE
const callsFile = process.env.KILO_RALPH_FAKE_CALLS
const args = process.argv.slice(2)

function logCall() {
  if (!callsFile) return
  fs.appendFileSync(callsFile, JSON.stringify({ bin: "gh", args }) + "\\n")
}

function readState() {
  return JSON.parse(fs.readFileSync(stateFile, "utf8"))
}

function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
}

function ensureDir(file) {
  fs.mkdirSync(require("node:path").dirname(file), { recursive: true })
}

function flagValue(name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function jsonFlag() {
  return flagValue("--json") || ""
}

function fail(message) {
  console.error(message)
  process.exit(2)
}

logCall()

if (args.includes("--version") || args[0] === "--version") {
  console.log("gh version 2.0.0 (fake)")
  process.exit(0)
}

if (args[0] === "auth") {
  process.exit(0)
}

if (!stateFile) fail("KILO_RALPH_FAKE_STATE is not set")
if (!existsSync(stateFile)) fail("fake state file missing: " + stateFile)

const state = readState()

function save() {
  ensureDir(stateFile)
  writeState(state)
}

if (args[0] === "repo" && args[1] === "view") {
  console.log("owner/repo")
  process.exit(0)
}

if (args[0] === "api") {
  const match = String(args[1] || "").match(/milestones\\/(\\d+)$/)
  if (!match) fail("unsupported api call: " + args.join(" "))
  console.log(state.milestoneTitle || "MVP")
  process.exit(0)
}

if (args[0] === "issue" && args[1] === "list") {
  const issues = (state.issues || [])
    .filter((issue) => (issue.state || "OPEN").toUpperCase() === "OPEN")
    .map((issue) => ({ number: issue.number, title: issue.title, url: issue.url }))
  console.log(JSON.stringify(issues))
  process.exit(0)
}

if (args[0] === "issue" && args[1] === "view") {
  const issue = (state.issues || []).find((item) => String(item.number) === String(args[2]))
  if (!issue) fail("issue not found: " + args[2])
  const output = (issue.state || "OPEN").toUpperCase()
  if (args.includes("--jq")) console.log(output)
  else console.log(JSON.stringify({ state: output }))
  process.exit(0)
}

if (args[0] === "issue" && args[1] === "close") {
  const issue = (state.issues || []).find((item) => String(item.number) === String(args[2]))
  if (!issue) fail("issue not found: " + args[2])
  issue.state = "CLOSED"
  save()
  console.log("closed #" + issue.number)
  process.exit(0)
}

if (args[0] === "pr" && args[1] === "list") {
  const head = flagValue("--head")
  const desiredState = (flagValue("--state") || "open").toLowerCase()
  const prs = (state.prs || [])
    .filter((pr) => !head || pr.head === head)
    .filter((pr) => desiredState === "all" || pr.state.toUpperCase() === "OPEN")
    .map((pr) => ({ number: pr.number, url: pr.url, state: pr.state.toUpperCase() }))
  console.log(JSON.stringify(prs))
  process.exit(0)
}

if (args[0] === "pr" && args[1] === "view") {
  const pr = (state.prs || []).find((item) => String(item.number) === String(args[2]))
  if (!pr) fail("pr not found: " + args[2])
  const fields = jsonFlag()
  if (fields.includes("reviews") || fields.includes("comments")) {
    console.log(
      JSON.stringify({
        reviews: pr.reviews || [],
        comments: pr.comments || [],
        headRefOid: pr.headRefOid || "sha1",
      }),
    )
    process.exit(0)
  }
  if (fields.includes("state")) {
    const output = pr.state.toUpperCase()
    if (args.includes("--jq")) console.log(output)
    else console.log(JSON.stringify({ state: output }))
    process.exit(0)
  }
}

fail("unsupported gh command: " + args.join(" "))
`

const FAKE_GH_EXISTS = FAKE_GH_SCRIPT.replace(
  'const fs = require("node:fs")',
  'const fs = require("node:fs")\nconst existsSync = fs.existsSync',
)

const FAKE_KILO_SCRIPT = `const fs = require("node:fs")

const callsFile = process.env.KILO_RALPH_FAKE_CALLS
const args = process.argv.slice(2)

if (callsFile) {
  fs.appendFileSync(callsFile, JSON.stringify({ bin: "kilo", args }) + "\\n")
}

if (args[0] === "--version" || args[0] === "-v") {
  console.log("kilo 1.0.0 (fake)")
  process.exit(0)
}

if (args[0] !== "run") {
  console.error("unsupported kilo command: " + args.join(" "))
  process.exit(2)
}

const exitCode = Number(process.env.KILO_RALPH_FAKE_KILO_EXIT || 0)
if (exitCode !== 0) {
  console.error("fake kilo run failure")
  process.exit(exitCode)
}

console.log("fake kilo run: " + (args[1] || ""))
process.exit(0)
`

function writeFakeBinaries(binDir: string): void {
  mkdirSync(binDir, { recursive: true })
  const ghScript = join(binDir, "fake-gh.cjs")
  const kiloScript = join(binDir, "fake-kilo.cjs")
  writeFileSync(ghScript, FAKE_GH_EXISTS, "utf8")
  writeFileSync(kiloScript, FAKE_KILO_SCRIPT, "utf8")

  if (process.platform === "win32") {
    writeFileSync(
      join(binDir, "gh.cmd"),
      `@echo off\r\nnode "%~dp0fake-gh.cjs" %*\r\n`,
      "utf8",
    )
    writeFileSync(
      join(binDir, "kilo.cmd"),
      `@echo off\r\nnode "%~dp0fake-kilo.cjs" %*\r\n`,
      "utf8",
    )
    return
  }

  for (const [name, script] of [
    ["gh", ghScript],
    ["kilo", kiloScript],
  ] as const) {
    const file = join(binDir, name)
    writeFileSync(file, `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`, "utf8")
    chmodSync(file, 0o755)
  }
}

export function environmentWithPath(
  binDir: string,
  extra: NodeJS.ProcessEnv = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  let currentPath = ""
  for (const [key, value] of Object.entries(base)) {
    if (key.toLowerCase() === "path") {
      currentPath = value ?? currentPath
      continue
    }
    env[key] = value
  }
  env.PATH = `${binDir}${delimiter}${currentPath}`
  return { ...env, ...extra }
}

export function runGit(directory: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  })
}

export type IntegrationProject = {
  root: string
  directory: string
  binDir: string
  stateFile: string
  callsFile: string
  env: NodeJS.ProcessEnv
  cleanup: () => void
}

export function createIntegrationProject(options: {
  config: Config
  state?: Partial<FakeState>
  env?: NodeJS.ProcessEnv
  files?: Record<string, string>
}): IntegrationProject {
  const root = mkdtempSync(join(tmpdir(), "ralph-int-"))
  const directory = join(root, "project")
  const binDir = join(root, "bin")
  const stateFile = join(root, "gh-state.json")
  const callsFile = join(root, "calls.jsonl")
  const homeDir = join(root, "home")
  mkdirSync(directory, { recursive: true })
  mkdirSync(homeDir, { recursive: true })

  const files = options.files ?? { "README.md": "hello ralph\n" }
  for (const [name, content] of Object.entries(files)) {
    const file = join(directory, name)
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, content, "utf8")
  }

  runGit(directory, ["init"])
  runGit(directory, ["config", "user.name", "Ralph Test"])
  runGit(directory, ["config", "user.email", "ralph@example.com"])
  runGit(directory, ["config", "commit.gpgsign", "false"])
  runGit(directory, ["add", "."])
  runGit(directory, ["commit", "-m", "chore: initial commit"])
  runGit(directory, ["branch", "-M", "main"])

  mkdirSync(join(directory, ".agents"), { recursive: true })
  writeFileSync(
    join(directory, ".agents", "ralph.config.json"),
    JSON.stringify(options.config, null, 2),
    "utf8",
  )

  writeFakeBinaries(binDir)
  writeFileSync(
    stateFile,
    JSON.stringify(
      {
        milestoneTitle: "MVP",
        issues: [],
        prs: [],
        ...options.state,
      },
      null,
      2,
    ),
    "utf8",
  )
  writeFileSync(callsFile, "", "utf8")

  const env = environmentWithPath(binDir, {
    KILO_RALPH_FAKE_STATE: stateFile,
    KILO_RALPH_FAKE_CALLS: callsFile,
    ...options.env,
  })

  return {
    root,
    directory,
    binDir,
    stateFile,
    callsFile,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

export function readFakeState(project: IntegrationProject): FakeState {
  return JSON.parse(readFileSync(project.stateFile, "utf8")) as FakeState
}

export function readFakeCalls(project: IntegrationProject): FakeCall[] {
  const raw = readFileSync(project.callsFile, "utf8").trim()
  if (!raw) return []
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as FakeCall)
}

export function createIntegrationRuntime(project: IntegrationProject): {
  runtime: Runtime
  logs: string[]
} {
  const logs: string[] = []
  const logger = createLogger({
    directory: project.directory,
    writeLine: (line) => logs.push(line),
  })
  const execFile: ExecFile = (command, args, options = {}) =>
    nodeExecFile(command, args, { ...options, env: project.env })

  const runtime = createRuntime({
    directory: project.directory,
    env: project.env,
    logger,
    platform: process.platform,
    homeDir: join(project.root, "home"),
    pid: process.pid,
    hostname: "ralph-test-host",
    now: () => new Date(),
    execFile,
  })
  return { runtime, logs }
}

export function lockPath(project: IntegrationProject): string {
  return join(project.directory, ".agents", "ralph.lock")
}

export function statePath(project: IntegrationProject): string {
  return join(project.directory, ".agents", "ralph.iterations.json")
}

export function currentBranch(project: IntegrationProject): string {
  return runGit(project.directory, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
}

export function hasLockFile(project: IntegrationProject): boolean {
  return existsSync(lockPath(project))
}
