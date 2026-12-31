import { existsSync } from "node:fs"
import { posix, win32 } from "node:path"

export type ResolvedCommand = {
  command: string
  shell: boolean
}

export function quoteForShell(arg: string): string {
  return /[\s"&|<>^]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg
}

export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): ResolvedCommand {
  const path = platform === "win32" ? win32 : posix
  const pathValue = env.PATH ?? env.Path ?? env.path ?? ""
  const dirs = pathValue.split(path.delimiter).filter(Boolean)

  if (platform !== "win32") {
    if (path.isAbsolute(command) || command.includes("/")) return { command, shell: false }
    for (const dir of dirs) {
      const candidate = path.join(dir, command)
      if (existsSync(candidate)) return { command: candidate, shell: false }
    }
    return { command, shell: false }
  }

  const exts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean)
  const lower = command.toLowerCase()
  const hasExtension = /\./.test(lower)
  const names = hasExtension ? [command] : exts.map((ext) => `${command}${ext}`)
  const direct =
    win32.isAbsolute(command) || command.includes("/") || command.includes("\\")
  const searchDirs = direct ? [""] : dirs

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = dir ? win32.join(dir, name) : name
      if (existsSync(candidate)) {
        return {
          command: candidate,
          shell: /\.(cmd|bat)$/i.test(candidate),
        }
      }
    }
  }

  return { command, shell: /\.(cmd|bat)$/i.test(command) }
}
