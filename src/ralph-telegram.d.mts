export const TELEGRAM_EVENT_NAMES: readonly [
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
]

export type TelegramEventName = (typeof TELEGRAM_EVENT_NAMES)[number]

export type TelegramPayload = Record<string, unknown>

export type TelegramConfig = {
  telegramEnabled?: boolean
  telegramEvents?: string[]
}

export type TelegramState = {
  telegramSent?: string[]
}

export type TelegramProcessState = {
  startSent: boolean
  warnedMissingEnv: boolean
}

export type TelegramNotifier = {
  notify: (event: TelegramEventName, data?: TelegramPayload) => Promise<boolean>
}

export type TelegramNotifierOptions = {
  getConfig: () => TelegramConfig | null | undefined
  log?: (message: string) => void
  state?: TelegramState
  saveState?: () => void
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  timeoutMs?: number
  processState?: TelegramProcessState
}

export function telegramEventsFor(
  config: TelegramConfig | null | undefined,
): readonly string[]
export function isTelegramEventEnabled(
  config: TelegramConfig | null | undefined,
  event: string,
): boolean
export function formatTelegramMessage(
  event: TelegramEventName,
  data?: TelegramPayload,
): string
export function telegramKey(event: TelegramEventName, data?: TelegramPayload): string
export function clampTelegramMessage(message: string): string
export function telegramErrorClass(error: unknown): string
export function createTelegramNotifier(options: TelegramNotifierOptions): TelegramNotifier
