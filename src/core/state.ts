import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { State } from "./types.js"

const COUNTER_NAME = "ralph.iterations.json"
const LOCK_NAME = "ralph.lock"
const LOG_NAME = "ralph.log"

export function stateDir(directory: string): string {
  return join(directory, ".agents")
}

export function counterFile(directory: string): string {
  return join(stateDir(directory), COUNTER_NAME)
}

export function lockFile(directory: string): string {
  return join(stateDir(directory), LOCK_NAME)
}

export function logFile(directory: string): string {
  return join(stateDir(directory), LOG_NAME)
}

export function defaultState(): State {
  return {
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

export function normalizeState(raw: unknown): State {
  const state: State =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? { ...defaultState(), ...(raw as Partial<State>) }
      : defaultState()
  if (!Number.isInteger(state.count)) state.count = 0
  if (!Number.isInteger(state.phaseIndex)) state.phaseIndex = 0
  if (!Number.isInteger(state.fixAttempts) || state.fixAttempts < 0) state.fixAttempts = 0
  state.fixPendingReview = state.fixPendingReview === true
  state.telegramSent = Array.isArray(state.telegramSent)
    ? state.telegramSent.filter((key): key is string => typeof key === "string")
    : []
  return state
}

export type StateStore = {
  file: string
  read: () => State
  save: (state: State) => void
}

export function createStateStore(directory: string): StateStore {
  const file = counterFile(directory)

  return {
    file,
    read(): State {
      return normalizeState(readJson(file))
    },
    save(state: State): void {
      mkdirSync(stateDir(directory), { recursive: true })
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
