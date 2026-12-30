import { execFile, spawn } from "node:child_process"
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { createInterface } from "node:readline"
import type { Plugin } from "@kilocode/plugin"

type Phase = {
  milestone: string
  branch?: string
  fixEnabled?: boolean
  finalizeEnabled?: boolean
}

type Config = {
  active?: boolean
  telegramEnabled?: boolean
  telegramEvents?: string[]
  milestone?: string
  branch?: string
  phases?: Phase[]
  prompt?: string
  propmt?: string
  prPrompt?: string
  reviewPrompt?: string
  model?: string
  reviewModel?: string
  reviewFallbackModel?: string
  reviewTimeoutMs?: number
  fixEnabled?: boolean
  fixPrompt?: string
  fixModel?: string
  fixMaxIterations?: number
  fixTimeoutMs?: number
  finalizeEnabled?: boolean
  finalizePrompt?: string
  finalizeModel?: string
  finalizeTimeoutMs?: number
  maxRepeatedToolCalls?: number
  agent?: string
  maxIterations?: number
  maxSteps?: number
  autoApprove?: boolean
  closeIssues?: boolean
  switchBranch?: boolean
}

type State = {
  count: number
  phaseIndex: number
  fixAttempts: number
  fixPendingReview: boolean
  telegramSent: string[]
}

type Verdict = "approve" | "changes" | "unknown"

const CONFIG_NAME = "ralph.config.json"
const COUNTER_NAME = "ralph.iterations.json"
const LOCK_NAME = "ralph.lock"
const LOG_NAME = "ralph.log"
const DEFAULT_MAX_REPEATED_TOOL_CALLS = 4
const DEFAULT_REVIEW_TIMEOUT_MS = 15 * 60 * 1000
const DEFAULT_FIX_MAX_ITERATIONS = 3
const DEFAULT_FIX_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_FINALIZE_TIMEOUT_MS = 30 * 60 * 1000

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

type RunContext = { issue?: number; pr?: number }

const DEFAULT_PR_PROMPT =
  "Создай PR из ветки {branch} в main с названием 'feat: {milestone}'. Если PR для этой ветки уже открыт, не создавай дубликат — сообщи его номер и URL."

const DEFAULT_REVIEW_PROMPT = [
  "Проведи code review PR #{pr} ({url}) из ветки {branch} в main.",
  "",
  "Ограничения:",
  "- Только чтение и публикация отзыва: не меняй файлы, не коммить и не пуш.",
  "- Номер PR уже известен: #{pr}. Не ищи его через gh pr list.",
  "- Не повторяй одинаковые команды: если вызов упал, исправь его или сообщи об ошибке; максимум 2 попытки.",
  "- Все файлы — UTF-8: текст отзыва создай инструментом write и публикуй из этого файла через `gh api --input` или `gh pr review --body-file`, не перекодируя его.",
  "- В PowerShell не используй `Get-Content`/`Set-Content`/`Out-File`/`>` без `-Encoding UTF8` — они ломают кириллицу.",
  "- Не запускай тесты и проверки: `npm test`, `npm run ci`, `npm run typecheck`, `npm run lint`, `npm run format:check` — они уже прогонялись pre-push и в CI. Оценивай код чтением; для статуса CI достаточно `gh pr checks {pr}`.",
  "- Не выводи дифф целиком: сначала `gh pr diff {pr} --name-only`, затем диффы по путям `git diff main...HEAD -- <path>` (или читай изменённые файлы).",
  "",
  "Порядок:",
  "1. Получи список изменённых файлов: gh pr diff {pr} --name-only",
  "2. Изучи диффы по файлам, PRD/план фазы в docs/ и релевантные исходники и тесты.",
  "3. Проверь архитектуру, безопасность, производительность, обработку ошибок, тесты и соответствие PRD.",
  "4. Опубликуй отзыв: gh pr review {pr} --comment --body-file <file>",
  "   Если gh pr review недоступен — gh pr comment {pr} --body-file <file>.",
  "   В теле отзыва отдельной строкой укажи итог:",
  "   RALPH_REVIEW_VERDICT: APPROVE — если PR готов к мержу, критических и важных замечаний нет;",
  "   RALPH_REVIEW_VERDICT: CHANGES_REQUESTED — если есть критические или важные замечания.",
  "5. В конце выведи отдельной строкой: REVIEW_POSTED: <url отзыва>.",
].join("\n")

const DEFAULT_FIX_PROMPT = [
  "В PR #{pr} ({url}) из ветки {branch} в main опубликовано code review с замечаниями.",
  "Исправь замечания из последнего отзыва — это попытка {iteration} из {maxIterations}.",
  "",
  "Ограничения:",
  "- Работай только в ветке {branch}; не создавай новых веток и PR.",
  "- Не публикуй code review и не комментируй PR: повторное ревью запустит цикл.",
  "- Не используй `--no-verify` и не меняй настройки git.",
  "- Не повторяй одинаковые команды: если вызов упал, исправь его или сообщи об ошибке.",
  "- Все файлы — UTF-8: правь их инструментами write/edit, не перезаписывай через PowerShell без `-Encoding UTF8`.",
  "",
  "Порядок:",
  "1. Получи последний отзыв: gh pr view {pr} --json reviews,comments",
  "2. Исправь все критические и важные замечания; мелкие — если это не расширяет скоуп.",
  "3. Прогони проверки: npm run ci (prisma generate, typecheck, тесты, build).",
  "4. Закоммить изменения (Conventional Commits) и запушь в {branch}.",
  "5. В конце выведи отдельной строкой: FIX_COMMITTED: <sha>.",
].join("\n")

const DEFAULT_FINALIZE_PROMPT = [
  "В PR #{pr} прочитай последний code review и исправь мелкие замечания.",
  "Затем закоммить и запушь изменения в ветку этого PR.",
  "После успешного завершения проверок смержи PR.",
  "В конце переключи локальную ветку на main и подтяни последние изменения из удалённого репозитория.",
].join("\n")

const running = new Set<string>()
const telegramProcessState = { startSent: false, warnedMissingEnv: false }
let cachedKiloBin: string | null = null

function stateDir(directory: string): string {
  return join(directory, ".agents")
}

function logFile(directory: string): string {
  return join(stateDir(directory), LOG_NAME)
}

function log(directory: string, message: string): void {
  const line = `[${new Date().toISOString()}] ${message}`
  try {
    mkdirSync(stateDir(directory), { recursive: true })
    appendFileSync(logFile(directory), `${line}\n`)
  } catch {
    // logging is best-effort
  }
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as T
  } catch {
    return fallback
  }
}

function configFile(directory: string): string | null {
  if (process.env.KILO_RALPH_CONFIG) return process.env.KILO_RALPH_CONFIG
  return [
    join(stateDir(directory), CONFIG_NAME),
    join(directory, ".claude", CONFIG_NAME),
  ].find((file) => existsSync(file)) ?? null
}

function readConfig(directory: string): Config | null {
  const file = configFile(directory)
  if (!file) return null
  const config = readJson<Config | null>(file, null)
  return config && typeof config === "object" ? config : null
}

function counterFile(directory: string): string {
  return join(stateDir(directory), COUNTER_NAME)
}

function lockFile(directory: string): string {
  return join(stateDir(directory), LOCK_NAME)
}

function readState(directory: string): State {
  const state = readJson<State>(counterFile(directory), {
    count: 0,
    phaseIndex: 0,
    fixAttempts: 0,
    fixPendingReview: false,
    telegramSent: [],
  })
  if (!Number.isInteger(state.count)) state.count = 0
  if (!Number.isInteger(state.phaseIndex)) state.phaseIndex = 0
  if (!Number.isInteger(state.fixAttempts) || state.fixAttempts < 0) state.fixAttempts = 0
  state.fixPendingReview = state.fixPendingReview === true
  state.telegramSent = Array.isArray(state.telegramSent)
    ? state.telegramSent.filter((key): key is string => typeof key === "string")
    : []
  return state
}

function saveState(directory: string, state: State): void {
  mkdirSync(stateDir(directory), { recursive: true })
  writeFileSync(counterFile(directory), JSON.stringify(state, null, 2))
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function acquireLock(directory: string): boolean {
  const lock = readJson<{ pid?: number } | null>(lockFile(directory), null)
  if (lock && typeof lock.pid === "number" && isAlive(lock.pid)) return false
  mkdirSync(stateDir(directory), { recursive: true })
  writeFileSync(lockFile(directory), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
  return true
}

function releaseLock(directory: string): void {
  const lock = readJson<{ pid?: number } | null>(lockFile(directory), null)
  if (lock && lock.pid === process.pid) {
    try {
      unlinkSync(lockFile(directory))
    } catch {
      // lock already gone
    }
  }
}

function execFileAsync(
  command: string,
  args: string[],
  options: { cwd?: string; timeout?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeout,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${command}: ${error.message}${stderr ? `\n${stderr}` : ""}`))
        else resolve(stdout)
      },
    )
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncate(value: unknown, limit: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text.length > limit ? `${text.slice(0, limit)}...` : text
}

function logKiloEvent(directory: string, event: Record<string, unknown>): void {
  const part = (event.part ?? {}) as Record<string, unknown>
  if (event.type === "tool_use") {
    const input = ((part.state as Record<string, unknown> | undefined)?.input ?? {}) as Record<string, unknown>
    const detail = input.command ?? input.description ?? JSON.stringify(input)
    log(directory, `  🔧 ${String(part.tool ?? "tool")}: ${truncate(detail, 300)}`)
    return
  }
  if (event.type === "text" && typeof part.text === "string" && part.text) {
    log(directory, `  💬 ${truncate(part.text, 500)}`)
    return
  }
  if (event.type === "error") {
    const error = (event.error ?? {}) as Record<string, unknown>
    const data = (error.data ?? {}) as Record<string, unknown>
    log(directory, `  💥 ${truncate(data.message ?? error.name ?? JSON.stringify(error), 500)}`)
  }
}

async function findPr(
  directory: string,
  branch: string,
  state: "open" | "all",
): Promise<{ number: number; url: string; state: string } | null> {
  const stdout = await execFileAsync(
    "gh",
    ["pr", "list", "--head", branch, "--state", state, "--json", "number,url,state", "--limit", "10"],
    { cwd: directory },
  )
  const prs = JSON.parse(stdout) as Array<{ number: number; url: string; state: string }>
  return prs[0] ?? null
}

type FeedbackEntry = { body: string; at: number; state?: string; commit?: string | null }

type Feedback = {
  reviews: number
  comments: number
  total: number
  headOid: string
  reviewEntries: FeedbackEntry[]
  commentEntries: FeedbackEntry[]
}

function timestamp(value: string | null | undefined): number {
  const parsed = Date.parse(value ?? "")
  return Number.isNaN(parsed) ? 0 : parsed
}

async function prFeedback(directory: string, prNumber: number): Promise<Feedback> {
  const stdout = await execFileAsync(
    "gh",
    ["pr", "view", String(prNumber), "--json", "reviews,comments,headRefOid"],
    { cwd: directory },
  )
  const data = JSON.parse(stdout) as {
    reviews?: Array<{
      body?: string | null
      state?: string | null
      submittedAt?: string | null
      commit?: { oid?: string | null } | null
    }>
    comments?: Array<{ body?: string | null; createdAt?: string | null }>
    headRefOid?: string | null
  }
  const reviews = Array.isArray(data.reviews) ? data.reviews : []
  const comments = Array.isArray(data.comments) ? data.comments : []
  return {
    reviews: reviews.length,
    comments: comments.length,
    total: reviews.length + comments.length,
    headOid: data.headRefOid ?? "",
    reviewEntries: reviews.map((review) => ({
      body: review.body ?? "",
      at: timestamp(review.submittedAt),
      state: review.state ?? "",
      commit: review.commit?.oid ?? null,
    })),
    commentEntries: comments.map((comment) => ({
      body: comment.body ?? "",
      at: timestamp(comment.createdAt),
    })),
  }
}

function verdictFromText(text: string): Verdict {
  return /^APPROVE$/i.test(text.trim()) ? "approve" : "changes"
}

function parseVerdict(body: string): Verdict {
  const marker = body.match(
    /RALPH_REVIEW_VERDICT\s*:?\s*(APPROVE|NEEDS[_ ]WORK|CHANGES[_ ]REQUESTED|REQUEST[_ ]CHANGES)/i,
  )
  if (marker) return verdictFromText(marker[1])
  const summaryLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^#{1,6}\s*Итог/i.test(line))
  if (!summaryLine) return "unknown"
  const approved = /APPROVE/i.test(summaryLine)
  const changes = /REQUEST[_ ]CHANGES|NEEDS[_ ]WORK/i.test(summaryLine)
  if (approved && !changes) return "approve"
  if (changes && !approved) return "changes"
  return "unknown"
}

function parseEntryVerdict(entry: FeedbackEntry): Verdict {
  if (entry.state === "APPROVED") return "approve"
  if (entry.state === "CHANGES_REQUESTED") return "changes"
  return parseVerdict(entry.body)
}

function newestVerdictEntry(
  reviewEntries: FeedbackEntry[],
  commentEntries: FeedbackEntry[],
): FeedbackEntry | null {
  const ordered = [...reviewEntries, ...commentEntries]
    .sort((a, b) => a.at - b.at)
    .reverse()
  for (const entry of ordered) {
    if (parseEntryVerdict(entry) !== "unknown") return entry
  }
  return null
}

function newestVerdict(
  reviewEntries: FeedbackEntry[],
  commentEntries: FeedbackEntry[],
): Verdict | null {
  const entry = newestVerdictEntry(reviewEntries, commentEntries)
  return entry ? parseEntryVerdict(entry) : null
}

function verdictLabel(verdict: Verdict): string {
  if (verdict === "approve") return "APPROVE"
  if (verdict === "changes") return "CHANGES_REQUESTED"
  return "не определён"
}

function reviewModelCandidates(config: Config): Array<string | undefined> {
  const models = [config.reviewModel, config.reviewFallbackModel, config.model].filter(
    (model): model is string => typeof model === "string" && model.trim().length > 0,
  )
  const unique = [...new Set(models)]
  return unique.length > 0 ? unique : [undefined]
}

function buildReviewPrompt(
  config: Config,
  pr: { number: number; url: string },
  phase: Phase,
): string {
  return renderPrompt(config.reviewPrompt ?? DEFAULT_REVIEW_PROMPT, phase)
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url)
}

function buildFixPrompt(
  config: Config,
  pr: { number: number; url: string },
  phase: Phase,
  iteration: number,
): string {
  const maxIterations = config.fixMaxIterations ?? DEFAULT_FIX_MAX_ITERATIONS
  return renderPrompt(config.fixPrompt ?? DEFAULT_FIX_PROMPT, phase)
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url)
    .replace(/\{iteration\}/g, () => String(iteration))
    .replace(/\{maxIterations\}/g, () => String(maxIterations))
}

function buildFinalizePrompt(
  config: Config,
  pr: { number: number; url: string },
  phase: Phase,
): string {
  return renderPrompt(config.finalizePrompt ?? DEFAULT_FINALIZE_PROMPT, phase)
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url)
}

function versionOf(directory: string): number {
  const match = directory.match(/kilo-code-(\d+)\.(\d+)\.(\d+)/)
  if (!match) return 0
  return Number(match[1]) * 1e6 + Number(match[2]) * 1e3 + Number(match[3])
}

async function resolveKilo(): Promise<string | null> {
  if (cachedKiloBin) return cachedKiloBin
  if (process.env.KILO_BIN) return (cachedKiloBin = process.env.KILO_BIN)

  try {
    await execFileAsync("kilo", ["--version"], { timeout: 10000 })
    return (cachedKiloBin = "kilo")
  } catch {
    // not on PATH, look for the binary bundled with the VS Code extension
  }

  const roots = [
    join(homedir(), ".vscode", "extensions"),
    join(homedir(), ".vscode-insiders", "extensions"),
  ]
  const binary = process.platform === "win32" ? "kilo.exe" : "kilo"
  const candidates: string[] = []

  for (const root of roots) {
    let entries: string[] = []
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.startsWith("kilocode.kilo-code-")) continue
      const candidate = join(root, entry, "bin", binary)
      if (existsSync(candidate)) candidates.push(candidate)
    }
  }

  candidates.sort((a, b) => versionOf(a) - versionOf(b))
  if (candidates.length === 0) return null
  return (cachedKiloBin = candidates[candidates.length - 1])
}

async function runKilo(
  directory: string,
  prompt: string,
  config: Config,
  model?: string,
  options: { json?: boolean; detectLoop?: boolean; timeoutMs?: number } = {},
): Promise<void> {
  const { json = false, detectLoop = false, timeoutMs = 0 } = options
  const bin = await resolveKilo()
  if (!bin) throw new Error("kilo CLI не найден: установите CLI или задайте KILO_BIN")

  const args = ["run", prompt, "--dir", directory]
  if (model) args.push("--model", model)
  if (config.agent) args.push("--agent", config.agent)
  if (config.autoApprove !== false) args.push("--auto")
  if (json) args.push("--format", "json")

  log(directory, `→ kilo run${model ? ` (${model})` : ""}: ${prompt}`)

  mkdirSync(stateDir(directory), { recursive: true })
  const fd = json ? null : openSync(logFile(directory), "a")
  let exitCode = 0
  try {
    exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd: directory,
        stdio: json ? ["ignore", "pipe", "pipe"] : ["ignore", fd!, fd!],
        env: { ...process.env, KILO_RALPH_CHILD: "1" },
        windowsHide: true,
      })

      let settled = false
      let aborted: string | null = null
      let timer: NodeJS.Timeout | null = null
      const recentToolCalls: string[] = []

      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        callback()
      }

      const abort = (reason: string): void => {
        if (aborted) return
        aborted = reason
        if (process.platform === "win32" && child.pid) {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          })
        }
        child.kill()
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => abort(`превышен таймаут ${Math.round(timeoutMs / 1000)} с`), timeoutMs)
      }

      if (json && child.stdout && child.stderr) {
        const stdout = createInterface({ input: child.stdout })
        stdout.on("line", (line) => {
          if (!line.trim()) return
          let event: Record<string, unknown>
          try {
            event = JSON.parse(line) as Record<string, unknown>
          } catch {
            log(directory, `  ${line}`)
            return
          }

          logKiloEvent(directory, event)

          if (!detectLoop || event.type !== "tool_use") return
          const part = (event.part ?? {}) as Record<string, unknown>
          const state = (part.state ?? {}) as Record<string, unknown>
          const input = (state.input ?? {}) as Record<string, unknown>
          const signature = `${String(part.tool)}:${typeof input.command === "string" ? input.command : JSON.stringify(input)}`
          recentToolCalls.push(signature)
          const limit = config.maxRepeatedToolCalls ?? DEFAULT_MAX_REPEATED_TOOL_CALLS
          const repeats = recentToolCalls.filter((item) => item === signature).length
          if (repeats >= limit) {
            abort(`повторяющийся tool-call ${String(part.tool ?? "tool")} (${repeats} раза)`)
          }
        })

        const stderr = createInterface({ input: child.stderr })
        stderr.on("line", (line) => {
          if (line.trim()) log(directory, `  ${line}`)
        })
      }

      child.on("error", (error) => finish(() => reject(error)))
      child.on("exit", (code, signal) => {
        const result = code ?? (signal ? 1 : 0)
        if (aborted) {
          log(directory, `⛔ kilo run остановлен: ${aborted}`)
          finish(() => reject(new Error(`kilo run остановлен: ${aborted}`)))
          return
        }
        log(directory, `← kilo run exited with ${result}`)
        if (result === 0) finish(() => resolve(result))
        else finish(() => reject(new Error(`kilo run exited with ${result}`)))
      })
    })
  } finally {
    if (fd !== null) closeSync(fd)
  }

  if (exitCode !== 0) throw new Error(`kilo run exited with ${exitCode}`)
}

const milestoneCache = new Map<string, { filter: string; title: string }>()
const repoCache = new Map<string, string>()

async function currentRepo(directory: string): Promise<string> {
  const cached = repoCache.get(directory)
  if (cached) return cached
  const stdout = await execFileAsync(
    "gh",
    ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
    { cwd: directory },
  )
  const repo = stdout.trim()
  repoCache.set(directory, repo)
  return repo
}

async function resolveMilestone(
  directory: string,
  raw: string,
): Promise<{ filter: string; title: string }> {
  const value = raw.trim()
  if (!value) throw new Error("milestone не задан в ralph.config.json")

  const cacheKey = `${directory}::${value}`
  const cached = milestoneCache.get(cacheKey)
  if (cached) return cached

  const url = value.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/milestone\/(\d+)\/?$/)
  const number = url ? url[3] : /^\d+$/.test(value) ? value : null

  let resolved: { filter: string; title: string }
  if (number) {
    const repo = url ? `${url[1]}/${url[2]}` : await currentRepo(directory)
    const title = (
      await execFileAsync("gh", ["api", `repos/${repo}/milestones/${number}`, "--jq", ".title"], {
        cwd: directory,
      })
    ).trim()
    resolved = { filter: number, title }
  } else {
    resolved = { filter: value, title: value }
  }

  milestoneCache.set(cacheKey, resolved)
  return resolved
}

async function listIssues(
  directory: string,
  milestone: string,
): Promise<Array<{ number: number; title: string; url: string }>> {
  if (!milestone) throw new Error("milestone не задан в ralph.config.json")
  const stdout = await execFileAsync(
    "gh",
    [
      "issue",
      "list",
      "--milestone",
      milestone,
      "--state",
      "open",
      "--json",
      "number,title,url",
      "--limit",
      "1000",
    ],
    { cwd: directory },
  )
  return (
    JSON.parse(stdout) as Array<{ number: number; title: string; url: string }>
  ).sort((a, b) => a.number - b.number)
}

function renderPrompt(
  template: string,
  phase: Phase,
  issue?: { number: number; title: string },
): string {
  return template
    .replace(/\{milestone\}/g, () => phase.milestone ?? "")
    .replace(/\{branch\}/g, () => phase.branch ?? "")
    .replace(/\{issue\}/g, () => (issue ? String(issue.number) : ""))
    .replace(/\{title\}/g, () => issue?.title ?? "")
}

async function ensureIssueClosed(
  directory: string,
  issue: { number: number; title: string },
  phase: Phase,
  close: boolean,
): Promise<boolean> {
  const state = await execFileAsync(
    "gh",
    ["issue", "view", String(issue.number), "--json", "state", "--jq", ".state"],
    { cwd: directory },
  )
  // The issue was picked from the open list, so a closed state here means it was
  // closed during the step — by the agent or by this loop. Both count as closed.
  if (state.trim().toUpperCase() !== "OPEN") {
    log(directory, `Issue #${issue.number} уже закрыта`)
    return true
  }
  if (!close) return false

  const comment = `Реализовано автоматически (ralph, ветка ${phase.branch ?? "—"}).`
  await execFileAsync("gh", ["issue", "close", String(issue.number), "--comment", comment], {
    cwd: directory,
  })
  log(directory, `✅ Issue #${issue.number} закрыта`)
  return true
}

async function ensureBranch(directory: string, phase: Phase, config: Config): Promise<void> {
  if (config.switchBranch === false || !phase.branch) return

  const branch = phase.branch
  const current = (
    await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: directory })
  ).trim()
  if (current === branch) return

  const dirty = (
    await execFileAsync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: directory })
  ).trim()
  if (dirty) {
    throw new Error(`нельзя переключиться на ${branch}: есть незакоммиченные изменения`)
  }

  const exists = async (ref: string): Promise<boolean> =>
    execFileAsync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: directory })
      .then(() => true)
      .catch(() => false)

  if ((await exists(`refs/heads/${branch}`)) || (await exists(`refs/remotes/origin/${branch}`))) {
    await execFileAsync("git", ["checkout", branch], { cwd: directory })
  } else {
    await execFileAsync("git", ["checkout", "-b", branch], { cwd: directory })
  }
  log(directory, `🌿 Переключено на ветку ${branch}`)
}

function currentPhase(config: Config, state: State): Phase | null {
  if (Array.isArray(config.phases)) return config.phases[state.phaseIndex] ?? null
  if (state.phaseIndex > 0) return null
  return { milestone: config.milestone ?? "", branch: config.branch }
}

async function ensurePr(
  directory: string,
  phase: Phase,
  config: Config,
  phaseNumber: number,
  notifier: TelegramNotifier,
): Promise<{ number: number; url: string; state: string } | null> {
  const branch = phase.branch
  if (!branch) return null

  const existing = await findPr(directory, branch, "open")
  if (existing) {
    log(directory, `ℹ️ PR уже существует: #${existing.number} ${existing.url}`)
    return existing
  }

  const closed = await findPr(directory, branch, "all")
  if (closed?.state === "MERGED") {
    log(directory, `ℹ️ PR #${closed.number} уже merged; создание PR и ревью пропускаем.`)
    return null
  }

  log(directory, `Создаём PR для ветки ${branch}...`)
  await runKilo(
    directory,
    renderPrompt(config.prPrompt ?? DEFAULT_PR_PROMPT, phase),
    config,
    config.reviewModel ?? config.model,
  )

  const created = await findPr(directory, branch, "open")
  if (!created) throw new Error(`PR для ветки ${branch} не найден после создания`)
  await notifier.notify("pr", {
    project: basename(directory),
    phase: phaseNumber,
    number: created.number,
    url: created.url,
  })
  return created
}

async function prState(directory: string, prNumber: number): Promise<string> {
  const stdout = await execFileAsync(
    "gh",
    ["pr", "view", String(prNumber), "--json", "state", "--jq", ".state"],
    { cwd: directory },
  )
  return stdout.trim().toUpperCase()
}

async function existingVerdict(
  directory: string,
  prNumber: number,
): Promise<Verdict | null> {
  const feedback = await prFeedback(directory, prNumber)
  return newestVerdict(feedback.reviewEntries, feedback.commentEntries)
}

async function runReview(
  directory: string,
  pr: { number: number; url: string } | null,
  phase: Phase,
  config: Config,
  notifier: TelegramNotifier,
  options: { force?: boolean } = {},
): Promise<Verdict> {
  if (!pr) return "approve"

  const before = await prFeedback(directory, pr.number)
  if (!options.force && before.total > 0) {
    log(
      directory,
      `ℹ️ В PR #${pr.number} уже есть отзывы (reviews: ${before.reviews}, comments: ${before.comments}); повторное ревью не требуется.`,
    )
    return "unknown"
  }
  if (options.force && before.total > 0) {
    log(directory, `🔍 Публикуем повторное ревью PR #${pr.number}...`)
  }

  let lastError: unknown = null
  for (const [index, model] of reviewModelCandidates(config).entries()) {
    if (index > 0) log(directory, `🔁 Повторное ревью на ${model ?? "модели по умолчанию"}...`)

    let runError: unknown = null
    try {
      await runKilo(directory, buildReviewPrompt(config, pr, phase), config, model, {
        json: true,
        detectLoop: true,
        timeoutMs: config.reviewTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
      })
    } catch (error) {
      runError = error
      log(directory, `⚠️ kilo run ревью завершился ошибкой: ${errorMessage(error)}`)
    }

    const after = await prFeedback(directory, pr.number)
    if (after.total > before.total) {
      log(
        directory,
        `✅ Code review опубликован для PR #${pr.number}: reviews ${before.reviews}→${after.reviews}, comments ${before.comments}→${after.comments}`,
      )
      const verdict =
        newestVerdict(
          after.reviewEntries.slice(before.reviews),
          after.commentEntries.slice(before.comments),
        ) ?? "unknown"
      log(directory, `📝 Вердикт ревью PR #${pr.number}: ${verdictLabel(verdict)}`)
      await notifier.notify("review", {
        project: basename(directory),
        pr: pr.number,
        url: pr.url,
        verdict: verdictLabel(verdict),
        reviewCount: after.total,
      })
      return verdict
    }

    lastError = runError ?? new Error("в PR не появилось ни review, ни комментария")
    log(directory, `⚠️ Ревью не опубликовано: ${errorMessage(lastError)}`)
  }

  throw new Error(`Code review для PR #${pr.number} не опубликован: ${errorMessage(lastError)}`)
}

async function headSha(directory: string): Promise<string> {
  return (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: directory })).trim()
}

async function runFix(
  directory: string,
  pr: { number: number; url: string },
  phase: Phase,
  config: Config,
  iteration: number,
  notifier: TelegramNotifier,
): Promise<void> {
  const branch = phase.branch
  if (!branch) throw new Error("fixEnabled: у фазы не задана branch")

  const before = await headSha(directory)
  await runKilo(
    directory,
    buildFixPrompt(config, pr, phase, iteration),
    config,
    config.fixModel ?? config.reviewModel ?? config.model,
    {
      json: true,
      detectLoop: true,
      timeoutMs: config.fixTimeoutMs ?? DEFAULT_FIX_TIMEOUT_MS,
    },
  )

  const currentBranch = (
    await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: directory })
  ).trim()
  if (currentBranch !== branch) {
    throw new Error(`сессия исправлений переключила ветку: ожидалась ${branch}, текущая ${currentBranch}`)
  }

  const dirty = (
    await execFileAsync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: directory })
  ).trim()
  if (dirty) {
    throw new Error(`после исправлений остались незакоммиченные изменения:\n${dirty}`)
  }

  const head = await headSha(directory)
  if (head === before) throw new Error("сессия исправлений не создала новых коммитов")

  const remoteLine = (
    await execFileAsync("git", ["ls-remote", "--heads", "origin", branch], { cwd: directory })
  ).trim()
  const remoteSha = remoteLine.split(/\s+/)[0] ?? ""
  if (remoteSha !== head) {
    throw new Error(`исправления не запушены в origin/${branch} (HEAD ${head.slice(0, 7)})`)
  }

  log(directory, `✅ Исправления закоммичены и запушены: ${head.slice(0, 7)}`)
  await notifier.notify("fix", {
    project: basename(directory),
    pr: pr.number,
    url: pr.url,
    iteration,
    maxIterations: config.fixMaxIterations ?? DEFAULT_FIX_MAX_ITERATIONS,
    sha: head.slice(0, 7),
  })
}

async function runReviewAndFix(
  directory: string,
  pr: { number: number; url: string },
  phase: Phase,
  config: Config,
  state: State,
  notifier: TelegramNotifier,
): Promise<Verdict> {
  const maxFix = config.fixMaxIterations ?? DEFAULT_FIX_MAX_ITERATIONS

  const feedback = await prFeedback(directory, pr.number)
  const lastEntry = newestVerdictEntry(feedback.reviewEntries, feedback.commentEntries)
  const existing = lastEntry ? parseEntryVerdict(lastEntry) : null
  if (existing === "approve") {
    state.fixAttempts = 0
    state.fixPendingReview = false
    saveState(directory, state)
    log(directory, `ℹ️ PR #${pr.number} уже одобрен (APPROVE); повторное ревью не требуется.`)
    return "approve"
  }

  const reviewedHead = lastEntry?.commit ?? null
  const reviewMatchesHead =
    reviewedHead !== null && feedback.headOid !== "" && reviewedHead === feedback.headOid

  let verdict: Verdict
  if (existing === "changes" && reviewMatchesHead) {
    log(
      directory,
      `ℹ️ Используем последний отзыв PR #${pr.number} (CHANGES_REQUESTED) для текущего HEAD ${feedback.headOid.slice(0, 7)}; повторное ревью не требуется.`,
    )
    verdict = "changes"
  } else {
    if (existing === "changes") {
      log(
        directory,
        `🔍 После последнего отзыва PR #${pr.number} появились новые коммиты (HEAD ${feedback.headOid.slice(0, 7)}); запускаем повторное ревью.`,
      )
    } else {
      log(directory, "🔍 Ревью PR...")
    }
    verdict = await runReview(directory, pr, phase, config, notifier, { force: true })
    state.fixPendingReview = false
    saveState(directory, state)
  }

  while (verdict !== "approve") {
    if (verdict === "unknown") {
      throw new Error(
        `не удалось определить вердикт ревью PR #${pr.number}: добавьте в reviewPrompt требование строки RALPH_REVIEW_VERDICT: APPROVE|CHANGES_REQUESTED`,
      )
    }
    if (state.fixAttempts >= maxFix) {
      throw new Error(
        `PR #${pr.number} не готов к мержу после ${maxFix} раундов исправлений; нужен ручной разбор`,
      )
    }

    state.fixAttempts++
    state.fixPendingReview = true
    saveState(directory, state)
    log(
      directory,
      `🛠 Раунд исправлений ${state.fixAttempts}/${maxFix} для PR #${pr.number}...`,
    )
    await runFix(directory, pr, phase, config, state.fixAttempts, notifier)
    log(directory, "🔍 Повторное ревью PR...")
    verdict = await runReview(directory, pr, phase, config, notifier, { force: true })
    state.fixPendingReview = false
    saveState(directory, state)
  }

  state.fixAttempts = 0
  saveState(directory, state)
  log(directory, `✅ PR #${pr.number} готов к мержу (APPROVE).`)
  return "approve"
}

async function runFinalize(
  directory: string,
  pr: { number: number; url: string },
  phase: Phase,
  config: Config,
): Promise<void> {
  const branch = phase.branch
  if (!branch) throw new Error("finalizeEnabled: у фазы не задана branch")

  const verdict = await existingVerdict(directory, pr.number)
  if (verdict !== "approve") {
    log(
      directory,
      `⏭ Финальный промпт пропущен: последний вердикт ревью PR #${pr.number} — ${verdictLabel(verdict ?? "unknown")}`,
    )
    return
  }

  log(directory, `🏁 Финальный промпт для PR #${pr.number}: мелкие правки, merge и обновление main...`)
  await runKilo(
    directory,
    buildFinalizePrompt(config, pr, phase),
    config,
    config.finalizeModel ?? config.reviewModel ?? config.model,
    {
      json: true,
      detectLoop: true,
      timeoutMs: config.finalizeTimeoutMs ?? DEFAULT_FINALIZE_TIMEOUT_MS,
    },
  )

  const state = await prState(directory, pr.number)
  if (state !== "MERGED") {
    throw new Error(
      `финальный промпт не смержил PR #${pr.number}: состояние ${state || "неизвестно"}`,
    )
  }

  const currentBranch = (
    await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: directory })
  ).trim()
  if (currentBranch !== "main") {
    throw new Error(`после финального промпта текущая ветка ${currentBranch}, ожидалась main`)
  }

  const dirty = (
    await execFileAsync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: directory })
  ).trim()
  if (dirty) {
    throw new Error(`после финального промпта остались незакоммиченные изменения:\n${dirty}`)
  }

  log(directory, `✅ PR #${pr.number} смержен, локальный main обновлён.`)
}

async function runStep(
  directory: string,
  config: Config,
  state: State,
  notifier: TelegramNotifier,
  context: RunContext,
): Promise<"next" | "done" | "limit"> {
  const rawPhase = currentPhase(config, state)
  if (!rawPhase) {
    log(directory, "🎉 Все фазы завершены.")
    await notifier.notify("done", { project: basename(directory), phase: state.phaseIndex })
    return "done"
  }

  const maxIterations = config.maxIterations ?? 10
  if (state.count >= maxIterations) {
    log(directory, `⛔ Лимит итераций (${maxIterations}) достигнут.`)
    await notifier.notify("limit", {
      project: basename(directory),
      phase: state.phaseIndex + 1,
      limit: maxIterations,
    })
    state.count = 0
    saveState(directory, state)
    return "limit"
  }

  await ensureBranch(directory, rawPhase, config)

  const milestone = await resolveMilestone(directory, rawPhase.milestone)
  const phase: Phase = { ...rawPhase, milestone: milestone.title }

  const issues = await listIssues(directory, milestone.filter)

  if (issues.length > 0) {
    state.count++
    saveState(directory, state)

    const next = issues[0]
    context.issue = next.number
    context.pr = undefined
    log(
      directory,
      `🔄 Фаза ${state.phaseIndex + 1} — Итерация ${state.count}/${maxIterations} — Issue #${next.number}: ${next.title}`,
    )
    log(directory, `📋 Осталось: ${issues.length}`)

    const template = config.prompt ?? config.propmt ?? ""
    if (!template.trim()) throw new Error("prompt не задан в ralph.config.json")

    await runKilo(directory, renderPrompt(template, phase, next), config, config.model)

    const closed = await ensureIssueClosed(
      directory,
      next,
      phase,
      config.closeIssues !== false,
    )
    if (closed) {
      await notifier.notify("issue", {
        project: basename(directory),
        phase: state.phaseIndex + 1,
        number: next.number,
        title: next.title,
        url: next.url,
        remaining: Math.max(0, issues.length - 1),
      })
    }
    return "next"
  }

  context.issue = undefined
  context.pr = undefined

  if (phase.branch) {
    log(directory, `✅ Фаза ${state.phaseIndex + 1} завершена.`)
    const pr = await ensurePr(directory, phase, config, state.phaseIndex + 1, notifier)
    if (pr) {
      context.pr = pr.number
      if ((phase.fixEnabled ?? config.fixEnabled) === false) {
        log(directory, "🔍 Ревью PR...")
        await runReview(directory, pr, phase, config, notifier)
      } else {
        await runReviewAndFix(directory, pr, phase, config, state, notifier)
      }
      if ((phase.finalizeEnabled ?? config.finalizeEnabled) !== false) {
        await runFinalize(directory, pr, phase, config)
      }
    }
  } else {
    log(directory, `✅ Фаза ${state.phaseIndex + 1} завершена.`)
  }

  await notifier.notify("phase", {
    project: basename(directory),
    phase: state.phaseIndex + 1,
    milestone: phase.milestone,
  })

  state.fixAttempts = 0
  state.fixPendingReview = false

  state.phaseIndex++
  state.count = 0
  saveState(directory, state)
  return "next"
}

async function runLoop(directory: string): Promise<void> {
  let config = readConfig(directory)
  if (!config?.active) return

  if (!acquireLock(directory)) {
    log(directory, "ralph: цикл уже выполняется, пропуск")
    return
  }

  const state = readState(directory)
  const notifier = createTelegramNotifier({
    getConfig: () => config,
    state,
    saveState: () => saveState(directory, state),
    log: (message) => log(directory, message),
    processState: telegramProcessState,
  })
  const context: RunContext = {}
  try {
    const startPhase = currentPhase(config, state)
    await notifier.notify("start", {
      project: basename(directory),
      phase: state.phaseIndex + 1,
      milestone: startPhase?.milestone ?? config.milestone ?? "",
      branch: startPhase?.branch ?? config.branch ?? "",
    })

    const maxSteps = config.maxSteps ?? 100
    for (let step = 0; step < maxSteps; step++) {
      const fresh = readConfig(directory)
      if (!fresh?.active) {
        log(directory, "ralph: остановлено, active=false")
        await notifier.notify("stop", {
          project: basename(directory),
          phase: state.phaseIndex + 1,
        })
        break
      }
      config = fresh

      const result = await runStep(directory, config, state, notifier, context)
      if (result === "done" || result === "limit") break
    }
  } catch (error) {
    await notifier.notify("error", {
      project: basename(directory),
      reason: errorMessage(error),
      phase: state.phaseIndex + 1,
      issue: context.issue,
      pr: context.pr,
    })
    log(directory, `💥 ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    throw error
  } finally {
    releaseLock(directory)
  }
}

const Ralph: Plugin = async ({ client, directory }) => ({
  event: async ({ event }) => {
    if (event.type !== "session.idle") return
    if (process.env.KILO_RALPH_CHILD === "1") return
    if (running.has(directory)) return

    const config = readConfig(directory)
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
    void runLoop(directory)
      .catch(() => undefined)
      .finally(() => running.delete(directory))
  },
})

export default { id: "ralph", server: Ralph }
