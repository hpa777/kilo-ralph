import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import type { Config, State } from "./types.js"

export const STATE_VERSION = 1
const COUNTER_NAME = "ralph.iterations.json"
const LOCK_NAME = "ralph.lock"
const LOG_NAME = "ralph.log"

export function stateDir(directory: string): string {
  return join(directory, ".agents")
}

export function resolveStateDir(
  directory: string,
  config?: Pick<Config, "stateDir"> | null,
): string {
  const custom = config?.stateDir?.trim()
  if (!custom) return stateDir(directory)
  return isAbsolute(custom) ? custom : resolve(directory, custom)
}

export function counterFile(directory: string, stateDirectory?: string): string {
  return join(stateDirectory ?? stateDir(directory), COUNTER_NAME)
}

export function lockFile(directory: string, stateDirectory?: string): string {
  return join(stateDirectory ?? stateDir(directory), LOCK_NAME)
}

export function logFile(directory: string, stateDirectory?: string): string {
  return join(stateDirectory ?? stateDir(directory), LOG_NAME)
}

export function defaultState(): State {
  return {
    version: STATE_VERSION,
    count: 0,
    phaseIndex: 0,
    fixAttempts: 0,
    fixPendingReview: false,
    telegramSent: [],
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown
  } catch {
    return null
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function migrateState(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) return { ...defaultState() }
  const input = { ...raw }
  const version =
    typeof input.version === "number" && Number.isInteger(input.version) && input.version > 0
      ? input.version
      : 0
  // Version 0 (unversioned legacy state) is structurally identical to version 1.
  if (version < 1) return { ...input, version: 1 }
  return input
}

function normalizePendingIssues(value: unknown): State["pendingIssues"] {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<number>()
  const pending: NonNullable<State["pendingIssues"]> = []
  for (const item of value) {
    if (!isPlainObject(item)) continue
    if (typeof item.number !== "number" || !Number.isInteger(item.number) || item.number <= 0) continue
    if (seen.has(item.number)) continue
    seen.add(item.number)
    pending.push({
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      url: typeof item.url === "string" ? item.url : "",
    })
  }
  return pending.length > 0 ? pending : undefined
}

export function normalizeState(raw: unknown): State {
  const migrated = migrateState(raw)
  const { pendingIssues, ...rest } = migrated
  const state: State = { ...defaultState(), ...(rest as Partial<State>) }
  if (!Number.isInteger(state.count)) state.count = 0
  if (!Number.isInteger(state.phaseIndex)) state.phaseIndex = 0
  if (!Number.isInteger(state.fixAttempts) || state.fixAttempts < 0) state.fixAttempts = 0
  state.fixPendingReview = state.fixPendingReview === true
  state.telegramSent = Array.isArray(state.telegramSent)
    ? state.telegramSent.filter((key): key is string => typeof key === "string")
    : []
  const normalizedPending = normalizePendingIssues(pendingIssues)
  if (normalizedPending) state.pendingIssues = normalizedPending
  state.version = STATE_VERSION
  return state
}

export type StateStore = {
  file: string
  read: () => State
  save: (state: State) => void
}

export function createStateStore(
  directory: string,
  config?: Pick<Config, "stateDir"> | null,
): StateStore {
  const directoryPath = resolveStateDir(directory, config)
  const file = counterFile(directory, directoryPath)

  return {
    file,
    read(): State {
      return normalizeState(readJson(file))
    },
    save(state: State): void {
      mkdirSync(dirname(file), { recursive: true })
      const temp = `${file}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
      try {
        writeFileSync(temp, JSON.stringify(state, null, 2))
        renameSync(temp, file)
      } catch (error) {
        try {
          unlinkSync(temp)
        } catch {
          // temp file already gone
        }
        throw error
      }
    },
  }
}
