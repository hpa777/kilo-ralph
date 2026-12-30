import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { stateDir } from "./state.js"
import type { Config } from "./types.js"

export const CONFIG_NAME = "ralph.config.json"

export function findConfigFile(directory: string, env: NodeJS.ProcessEnv): string | null {
  const override = env.KILO_RALPH_CONFIG
  if (override) return isAbsolute(override) ? override : resolve(directory, override)
  return [
    join(stateDir(directory), CONFIG_NAME),
    join(directory, ".claude", CONFIG_NAME),
  ].find((file) => existsSync(file)) ?? null
}

export function readConfigFile(file: string): Config | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Config)
      : null
  } catch {
    return null
  }
}

export function readConfig(directory: string, env: NodeJS.ProcessEnv): Config | null {
  const file = findConfigFile(directory, env)
  if (!file) return null
  return readConfigFile(file)
}
