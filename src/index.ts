import { homedir, hostname as osHostname } from "node:os"
import type { Plugin } from "@kilocode/plugin"
import { loadConfig } from "./core/config.js"
import { createLogger, secretsFromEnv } from "./core/logger.js"
import { createRuntime } from "./core/loop.js"
import { resolveStateDir } from "./core/state.js"
import { registerProcessSignals } from "./signals.js"

export const TELEGRAM_EVENT_NAMES = [
  "start",
  "issue",
  "phase",
  "pr",
  "review",
  "fix",
  "error",
  "limit",
  "done",
  "stop",
] as const

export type TelegramEventName = (typeof TELEGRAM_EVENT_NAMES)[number]

const TELEGRAM_MAX_MESSAGE_LENGTH = 3900
const TELEGRAM_TITLE_LIMIT = 200
const TELEGRAM_REASON_LIMIT = 500
const TELEGRAM_TIMEOUT_MS = 10_000
const TELEGRAM_SENT_LIMIT = 100

type TelegramConfig = { telegramEnabled?: boolean; telegramEvents?: string[] }

type TelegramPayload = Record<string, unknown>

function telegramText(value: unknown): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
}

function telegramTruncate(value: unknown, limit: number): string {
  const valueText = telegramText(value)
  return valueText.length > limit ? `${valueText.slice(0, limit - 3)}...` : valueText
}

function telegramNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) ? value : fallback
}

export function telegramEventsFor(config: TelegramConfig | null | undefined): readonly string[] {
  if (config && Array.isArray(config.telegramEvents)) return config.telegramEvents
  return TELEGRAM_EVENT_NAMES
}

export function isTelegramEventEnabled(
  config: TelegramConfig | null | undefined,
  event: string,
): boolean {
  return config?.telegramEnabled === true && telegramEventsFor(config).includes(event)
}

export function formatTelegramMessage(
  event: TelegramEventName,
  data: TelegramPayload = {},
): string {
  const project = telegramText(data.project) || "ralph"
  const phase = telegramNumber(data.phase, 1)
  const url = telegramText(data.url)

  switch (event) {
    case "start": {
      const milestone = telegramText(data.milestone) || "—"
      const branch = telegramText(data.branch) || "—"
      return `🚀 Ralph ${project}: фаза ${phase}, milestone «${milestone}», ветка ${branch}`
    }
    case "issue": {
      const title = telegramTruncate(data.title, TELEGRAM_TITLE_LIMIT)
      const remaining = telegramNumber(data.remaining, 0)
      return `✅ Issue #${telegramNumber(data.number, 0)} закрыта: ${title}\nОсталось в фазе: ${remaining}${url ? `\n${url}` : ""}`
    }
    case "phase": {
      const milestone = telegramText(data.milestone) || "—"
      return `🏁 Фаза ${phase} завершена: ${milestone}`
    }
    case "pr":
      return `🔀 PR #${telegramNumber(data.number, 0)} создан${url ? `\n${url}` : ""}`
    case "review": {
      const verdict = telegramText(data.verdict) || "не определён"
      return `📝 Ревью PR #${telegramNumber(data.pr, 0)}: ${verdict}${url ? `\n${url}` : ""}`
    }
    case "fix": {
      const iteration = telegramNumber(data.iteration, 0)
      const maxIterations = telegramNumber(data.maxIterations, 0)
      const sha = telegramText(data.sha) || "—"
      return `🛠 Исправления ${iteration}/${maxIterations}: ${sha}${url ? `\n${url}` : ""}`
    }
    case "error": {
      const reason = telegramTruncate(data.reason, TELEGRAM_REASON_LIMIT) || "неизвестная ошибка"
      const context: string[] = []
      if (typeof data.phase === "number" && Number.isInteger(data.phase)) {
        context.push(`фаза ${data.phase}`)
      }
      if (typeof data.issue === "number" && Number.isInteger(data.issue)) {
        context.push(`issue #${data.issue}`)
      }
      if (typeof data.pr === "number" && Number.isInteger(data.pr)) {
        context.push(`PR #${data.pr}`)
      }
      return `💥 Ralph: ошибка: ${reason}${context.length > 0 ? `\nКонтекст: ${context.join(", ")}` : ""}`
    }
    case "limit": {
      const limit = telegramNumber(data.limit, 0)
      return `⛔ Лимит итераций ${limit} в фазе ${phase}`
    }
    case "done":
      return `🎉 Ralph: все фазы завершены (${project})`
    case "stop":
      return `⏹ Ralph остановлен (active=false), фаза ${phase}`
    default:
      return `${event}: ${JSON.stringify(data)}`
  }
}

export function telegramKey(event: TelegramEventName, data: TelegramPayload = {}): string {
  const phase = telegramNumber(data.phase, 0)
  switch (event) {
    case "start":
      return "start"
    case "issue":
      return `issue:${phase}:${telegramNumber(data.number, 0)}`
    case "phase":
      return `phase:${phase}:${telegramText(data.milestone)}`
    case "pr":
      return `pr:${phase}:${telegramNumber(data.number, 0)}`
    case "review":
      return `review:${telegramNumber(data.pr, 0)}:${telegramNumber(data.reviewCount, 0)}`
    case "fix":
      return `fix:${telegramNumber(data.pr, 0)}:${telegramNumber(data.iteration, 0)}:${telegramText(data.sha)}`
    case "error":
      return `error:${phase}:${telegramNumber(data.issue, 0)}:${telegramNumber(data.pr, 0)}:${telegramTruncate(data.reason, 100)}`
    case "limit":
      return `limit:${phase}:${telegramNumber(data.limit, 0)}`
    case "done":
      return `done:${phase}`
    case "stop":
      return `stop:${phase}`
    default:
      return `${event}:${JSON.stringify(data)}`
  }
}

export function clampTelegramMessage(message: string): string {
  return message.length > TELEGRAM_MAX_MESSAGE_LENGTH
    ? `${message.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH - 3)}...`
    : message
}

export function telegramErrorClass(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "таймаут"
    if (error.message.includes("таймаут")) return "таймаут"
    const http = error.message.match(/HTTP\s+(\d{3})/)
    if (http) return `HTTP ${http[1]}`
  }
  return "сеть"
}

type TelegramNotifierOptions = {
  getConfig: () => TelegramConfig | null | undefined
  log?: (message: string) => void
  state?: { telegramSent?: string[] }
  saveState?: () => void
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  timeoutMs?: number
  processState?: TelegramProcessState
}

type TelegramProcessState = { startSent: boolean; warnedMissingEnv: boolean }

export type TelegramNotifier = {
  notify: (event: TelegramEventName, data?: TelegramPayload) => Promise<boolean>
}

export function createTelegramNotifier(options: TelegramNotifierOptions): TelegramNotifier {
  const log = options.log ?? (() => undefined)
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? TELEGRAM_TIMEOUT_MS
  const state = options.state
  const processState: TelegramProcessState = options.processState ?? {
    startSent: false,
    warnedMissingEnv: false,
  }

  function sentKeys(): string[] {
    if (!state) return []
    if (!Array.isArray(state.telegramSent)) state.telegramSent = []
    return state.telegramSent
  }

  function hasSent(key: string): boolean {
    return sentKeys().includes(key)
  }

  function markSent(key: string): void {
    const keys = sentKeys()
    if (!keys.includes(key)) keys.push(key)
    if (keys.length > TELEGRAM_SENT_LIMIT) keys.splice(0, keys.length - TELEGRAM_SENT_LIMIT)
    options.saveState?.()
  }

  async function send(token: string, chatId: string, message: string): Promise<void> {
    const url = `https://api.telegram.org/bot${token}/sendMessage`
    let response: Response
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw new Error("telegram: таймаут")
      }
      throw new Error(`telegram: ${error instanceof Error ? error.name : "network"}`)
    }

    if (!response.ok) throw new Error(`telegram: HTTP ${response.status}`)

    const body = (await response.json().catch(() => null)) as { ok?: boolean } | null
    if (body && body.ok === false) throw new Error("telegram: API error")
  }

  return {
    async notify(event, data = {}): Promise<boolean> {
      if ((options.env ?? process.env).KILO_RALPH_CHILD === "1") return false
      if (!isTelegramEventEnabled(options.getConfig(), event)) return false

      if (event === "start") {
        if (processState.startSent) return false
      } else if (hasSent(telegramKey(event, data))) {
        return false
      }

      const env = options.env ?? process.env
      const token = telegramText(env.TELEGRAM_BOT_TOKEN)
      const chatId = telegramText(env.TELEGRAM_CHAT_ID)
      if (!token || !chatId) {
        if (!processState.warnedMissingEnv) {
          processState.warnedMissingEnv = true
          log("telegram: отправка отключена — не заданы TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID")
        }
        return false
      }

      const message = clampTelegramMessage(formatTelegramMessage(event, data))
      try {
        await send(token, chatId, message)
      } catch (error) {
        log(`telegram: не удалось отправить событие ${event}: ${telegramErrorClass(error)}`)
        return false
      }

      if (event === "start") processState.startSent = true
      else markSent(telegramKey(event, data))
      log(`telegram: отправлено событие ${event}`)
      return true
    },
  }
}

const running = new Set<string>()
const telegramProcessState = { startSent: false, warnedMissingEnv: false }

const Ralph: Plugin = async ({ client, directory }) => ({
  event: async ({ event }) => {
    if (event.type !== "session.idle") return
    if (process.env.KILO_RALPH_CHILD === "1") return
    if (running.has(directory)) return

    const home = homedir()
    const loaded = loadConfig(directory, process.env, { homeDir: home })
    if (loaded.status === "invalid") {
      console.error(`[ralph] ${loaded.file}: ${loaded.errors.join("; ")}`)
      return
    }
    const config = loaded.status === "ok" ? loaded.config : null
    if (!config?.active) return

    try {
      const session = await client.session.get({
        path: { id: event.properties.sessionID },
        query: { directory },
      })
      if (session?.data?.parentID) return
    } catch (error) {
      console.error("[ralph] cannot inspect session, continuing", error)
    }

    running.add(directory)
    const logger = createLogger({
      directory,
      stateDir: resolveStateDir(directory, config),
      secrets: secretsFromEnv(process.env),
    })
    const runtime = createRuntime({
      directory,
      env: process.env,
      logger,
      platform: process.platform,
      homeDir: home,
      pid: process.pid,
      hostname: osHostname(),
      now: () => new Date(),
      registerSignals: registerProcessSignals,
      notifierFactory: ({ getConfig, state, saveState, log }) =>
        createTelegramNotifier({
          getConfig,
          state,
          saveState,
          log,
          env: process.env,
          processState: telegramProcessState,
        }),
    })
    void runtime
      .runLoop({ resetProgress: false })
      .then((result) => {
        if (result.status === "locked") logger.log("ralph: цикл уже выполняется, пропуск")
      })
      .catch(() => undefined)
      .finally(() => running.delete(directory))
  },
})

export default { id: "ralph", server: Ralph }
