import { execFile, spawn } from "node:child_process"
import { basename } from "node:path"
import {
  createGit,
  ensureBranch,
  type Git,
} from "./git.js"
import {
  createGitHub,
  newestVerdict,
  newestVerdictEntry,
  parseEntryVerdict,
  verdictLabel,
  type GitHub,
  type MilestoneRef,
} from "./github.js"
import {
  createKilo,
  type Kilo,
  type SpawnFn,
} from "./kilo.js"
import { quoteForShell, resolveExecutable } from "./exec.js"
import { createLock, type Lock } from "./lock.js"
import {
  buildFinalizePrompt,
  buildFixPrompt,
  buildReviewPrompt,
  DEFAULT_FINALIZE_PROMPT,
  DEFAULT_FIX_MAX_ITERATIONS,
  DEFAULT_FIX_PROMPT,
  DEFAULT_PR_PROMPT,
  DEFAULT_REVIEW_PROMPT,
  renderPrompt,
} from "./prompt.js"
import { createStateStore, lockFile, resolveStateDir, type StateStore } from "./state.js"
import { ConfigError, loadConfig } from "./config.js"
import { runPreflight } from "./preflight.js"
import type {
  CloseMode,
  Config,
  ExecFile,
  Issue,
  Logger,
  Notifier,
  NotifierFactory,
  Phase,
  PrInfo,
  RunContext,
  RunLoopResult,
  RunStepResult,
  State,
  Verdict,
} from "./types.js"

export const DEFAULT_REVIEW_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_FIX_TIMEOUT_MS = 30 * 60 * 1000
export const DEFAULT_FINALIZE_TIMEOUT_MS = 30 * 60 * 1000
export const DEFAULT_LOCK_TTL_MINUTES = 24 * 60
export { DEFAULT_FIX_MAX_ITERATIONS, DEFAULT_FINALIZE_PROMPT, DEFAULT_FIX_PROMPT, DEFAULT_PR_PROMPT, DEFAULT_REVIEW_PROMPT }

export type LoopServices = {
  directory: string
  logger: Logger
  git: Git
  github: GitHub
  kilo: Kilo
  stateStore: StateStore
  notifier: Notifier
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function reviewModelCandidates(config: Config): Array<string | undefined> {
  const models = [config.reviewModel, config.reviewFallbackModel, config.model].filter(
    (model): model is string => typeof model === "string" && model.trim().length > 0,
  )
  const unique = [...new Set(models)]
  return unique.length > 0 ? unique : [undefined]
}

export function currentPhase(config: Config, state: State): Phase | null {
  if (Array.isArray(config.phases)) return config.phases[state.phaseIndex] ?? null
  if (state.phaseIndex > 0) return null
  return { milestone: config.milestone ?? "", branch: config.branch }
}

export function resolveCloseMode(config: Config): CloseMode {
  if (config.closeMode === "after-run" || config.closeMode === "after-merge") {
    return config.closeMode
  }
  return config.closeIssues === false ? "after-merge" : "after-run"
}

type EnsurePrResult = {
  pr: PrInfo | null
  merged: boolean
}

async function ensurePr(
  services: LoopServices,
  phase: Phase,
  config: Config,
  phaseNumber: number,
): Promise<EnsurePrResult> {
  const { github, kilo, logger, notifier, directory } = services
  const branch = phase.branch
  if (!branch) return { pr: null, merged: false }

  const existing = await github.findPr(branch, "open")
  if (existing) {
    logger.log(`ℹ️ PR уже существует: #${existing.number} ${existing.url}`)
    return { pr: existing, merged: false }
  }

  const closed = await github.findPr(branch, "all")
  if (closed?.state === "MERGED") {
    logger.log(`ℹ️ PR #${closed.number} уже merged; создание PR и ревью пропускаем.`)
    return { pr: null, merged: true }
  }

  logger.log(`Создаём PR для ветки ${branch}...`)
  await kilo.runKilo(
    renderPrompt(config.prPrompt ?? DEFAULT_PR_PROMPT, phase, undefined, {
      baseBranch: config.baseBranch,
    }),
    config,
    config.reviewModel ?? config.model,
  )

  const created = await github.findPr(branch, "open")
  if (!created) throw new Error(`PR для ветки ${branch} не найден после создания`)
  await notifier.notify("pr", {
    project: basename(directory),
    phase: phaseNumber,
    number: created.number,
    url: created.url,
  })
  return { pr: created, merged: false }
}

async function runReview(
  services: LoopServices,
  pr: PrInfo | null,
  phase: Phase,
  config: Config,
  options: { force?: boolean } = {},
): Promise<Verdict> {
  const { github, kilo, logger, notifier, directory } = services
  if (!pr) return "approve"

  const before = await github.prFeedback(pr.number)
  if (!options.force && before.total > 0) {
    logger.log(
      `ℹ️ В PR #${pr.number} уже есть отзывы (reviews: ${before.reviews}, comments: ${before.comments}); повторное ревью не требуется.`,
    )
    return "unknown"
  }
  if (options.force && before.total > 0) {
    logger.log(`🔍 Публикуем повторное ревью PR #${pr.number}...`)
  }

  let lastError: unknown = null
  for (const [index, model] of reviewModelCandidates(config).entries()) {
    if (index > 0) {
      logger.log(`🔁 Повторное ревью на ${model ?? "модели по умолчанию"}...`)
    }

    let runError: unknown = null
    try {
      await kilo.runKilo(buildReviewPrompt(config, pr, phase), config, model, {
        json: true,
        detectLoop: true,
        timeoutMs: config.reviewTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
      })
    } catch (error) {
      runError = error
      logger.log(`⚠️ kilo run ревью завершился ошибкой: ${errorMessage(error)}`)
    }

    const after = await github.prFeedback(pr.number)
    if (after.total > before.total) {
      logger.log(
        `✅ Code review опубликован для PR #${pr.number}: reviews ${before.reviews}→${after.reviews}, comments ${before.comments}→${after.comments}`,
      )
      const verdict =
        newestVerdict(
          after.reviewEntries.slice(before.reviews),
          after.commentEntries.slice(before.comments),
        ) ?? "unknown"
      logger.log(`📝 Вердикт ревью PR #${pr.number}: ${verdictLabel(verdict)}`)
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
    logger.log(`⚠️ Ревью не опубликовано: ${errorMessage(lastError)}`)
  }

  throw new Error(`Code review для PR #${pr.number} не опубликован: ${errorMessage(lastError)}`)
}

async function runFix(
  services: LoopServices,
  pr: PrInfo,
  phase: Phase,
  config: Config,
  iteration: number,
): Promise<void> {
  const { git, kilo, logger, notifier, directory } = services
  const branch = phase.branch
  if (!branch) throw new Error("fixEnabled: у фазы не задана branch")

  const before = await git.headSha()
  await kilo.runKilo(
    buildFixPrompt(config, pr, phase, iteration),
    config,
    config.fixModel ?? config.reviewModel ?? config.model,
    {
      json: true,
      detectLoop: true,
      timeoutMs: config.fixTimeoutMs ?? DEFAULT_FIX_TIMEOUT_MS,
    },
  )

  const currentBranch = await git.currentBranch()
  if (currentBranch !== branch) {
    throw new Error(
      `сессия исправлений переключила ветку: ожидалась ${branch}, текущая ${currentBranch}`,
    )
  }

  const dirty = await git.status()
  if (dirty) {
    throw new Error(`после исправлений остались незакоммиченные изменения:\n${dirty}`)
  }

  const head = await git.headSha()
  if (head === before) throw new Error("сессия исправлений не создала новых коммитов")

  const remoteSha = await git.remoteHeadSha(branch)
  if (remoteSha !== head) {
    throw new Error(`исправления не запушены в origin/${branch} (HEAD ${head.slice(0, 7)})`)
  }

  logger.log(`✅ Исправления закоммичены и запушены: ${head.slice(0, 7)}`)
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
  services: LoopServices,
  pr: PrInfo,
  phase: Phase,
  config: Config,
  state: State,
): Promise<Verdict> {
  const { github, logger, stateStore } = services
  const maxFix = config.fixMaxIterations ?? DEFAULT_FIX_MAX_ITERATIONS
  const saveState = () => stateStore.save(state)

  const feedback = await github.prFeedback(pr.number)
  const lastEntry = newestVerdictEntry(feedback.reviewEntries, feedback.commentEntries)
  const existing = lastEntry ? parseEntryVerdict(lastEntry) : null
  if (existing === "approve") {
    state.fixAttempts = 0
    state.fixPendingReview = false
    saveState()
    logger.log(`ℹ️ PR #${pr.number} уже одобрен (APPROVE); повторное ревью не требуется.`)
    return "approve"
  }

  const reviewedHead = lastEntry?.commit ?? null
  const reviewMatchesHead =
    reviewedHead !== null && feedback.headOid !== "" && reviewedHead === feedback.headOid

  let verdict: Verdict
  if (existing === "changes" && reviewMatchesHead) {
    logger.log(
      `ℹ️ Используем последний отзыв PR #${pr.number} (CHANGES_REQUESTED) для текущего HEAD ${feedback.headOid.slice(0, 7)}; повторное ревью не требуется.`,
    )
    verdict = "changes"
  } else {
    if (existing === "changes") {
      logger.log(
        `🔍 После последнего отзыва PR #${pr.number} появились новые коммиты (HEAD ${feedback.headOid.slice(0, 7)}); запускаем повторное ревью.`,
      )
    } else {
      logger.log("🔍 Ревью PR...")
    }
    verdict = await runReview(services, pr, phase, config, { force: true })
    state.fixPendingReview = false
    saveState()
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
    saveState()
    logger.log(`🛠 Раунд исправлений ${state.fixAttempts}/${maxFix} для PR #${pr.number}...`)
    await runFix(services, pr, phase, config, state.fixAttempts)
    logger.log("🔍 Повторное ревью PR...")
    verdict = await runReview(services, pr, phase, config, { force: true })
    state.fixPendingReview = false
    saveState()
  }

  state.fixAttempts = 0
  saveState()
  logger.log(`✅ PR #${pr.number} готов к мержу (APPROVE).`)
  return "approve"
}

async function existingVerdict(github: GitHub, prNumber: number): Promise<Verdict | null> {
  const feedback = await github.prFeedback(prNumber)
  return newestVerdict(feedback.reviewEntries, feedback.commentEntries)
}

async function runFinalize(
  services: LoopServices,
  pr: PrInfo,
  phase: Phase,
  config: Config,
): Promise<boolean> {
  const { git, github, kilo, logger } = services
  const branch = phase.branch
  if (!branch) throw new Error("finalizeEnabled: у фазы не задана branch")

  const verdict = await existingVerdict(github, pr.number)
  if (verdict !== "approve") {
    logger.log(
      `⏭ Финальный промпт пропущен: последний вердикт ревью PR #${pr.number} — ${verdictLabel(verdict ?? "unknown")}`,
    )
    return false
  }

  logger.log(`🏁 Финальный промпт для PR #${pr.number}: мелкие правки, merge и обновление main...`)
  await kilo.runKilo(
    buildFinalizePrompt(config, pr, phase),
    config,
    config.finalizeModel ?? config.reviewModel ?? config.model,
    {
      json: true,
      detectLoop: true,
      timeoutMs: config.finalizeTimeoutMs ?? DEFAULT_FINALIZE_TIMEOUT_MS,
    },
  )

  const state = await github.prState(pr.number)
  if (state !== "MERGED") {
    throw new Error(
      `финальный промпт не смержил PR #${pr.number}: состояние ${state || "неизвестно"}`,
    )
  }

  const baseBranch = config.baseBranch ?? "main"
  const currentBranch = await git.currentBranch()
  if (currentBranch !== baseBranch) {
    throw new Error(
      `после финального промпта текущая ветка ${currentBranch}, ожидалась ${baseBranch}`,
    )
  }

  const dirty = await git.status()
  if (dirty) {
    throw new Error(`после финального промпта остались незакоммиченные изменения:\n${dirty}`)
  }

  logger.log(`✅ PR #${pr.number} смержен, локальный ${baseBranch} обновлён.`)
  return true
}

export async function runStep(
  services: LoopServices,
  config: Config,
  state: State,
  context: RunContext,
): Promise<RunStepResult> {
  const { directory, logger, git, github, kilo, stateStore, notifier } = services
  const project = basename(directory)
  const saveState = () => stateStore.save(state)

  const rawPhase = currentPhase(config, state)
  if (!rawPhase) {
    logger.log("🎉 Все фазы завершены.")
    await notifier.notify("done", { project, phase: state.phaseIndex })
    return "done"
  }

  const maxIterations = config.maxIterations ?? 10
  if (state.count >= maxIterations) {
    logger.log(`⛔ Лимит итераций (${maxIterations}) достигнут.`)
    await notifier.notify("limit", {
      project,
      phase: state.phaseIndex + 1,
      limit: maxIterations,
    })
    state.count = 0
    saveState()
    return "limit"
  }

  await ensureBranch(git, rawPhase, config, logger)

  const milestone: MilestoneRef = await github.resolveMilestone(rawPhase.milestone)
  const phase: Phase = { ...rawPhase, milestone: milestone.title }

  const pendingNumbers = new Set((state.pendingIssues ?? []).map((issue) => issue.number))
  const issues = (await github.listIssues(milestone.filter)).filter(
    (issue) => !pendingNumbers.has(issue.number),
  )
  const notifyIssueClosed = (issue: Issue, remaining: number) =>
    notifier.notify("issue", {
      project,
      phase: state.phaseIndex + 1,
      number: issue.number,
      title: issue.title,
      url: issue.url,
      remaining,
    })

  if (issues.length > 0) {
    const next = issues[0]
    context.issue = next.number
    context.pr = undefined
    logger.log(
      `🔄 Фаза ${state.phaseIndex + 1} — Итерация ${state.count + 1}/${maxIterations} — Issue #${next.number}: ${next.title}`,
    )
    logger.log(`📋 Осталось: ${issues.length}`)

    const template = config.prompt ?? config.propmt ?? ""
    if (!template.trim()) throw new Error("prompt не задан в ralph.config.json")

    const runOptions = config.runTimeoutMs ? { timeoutMs: config.runTimeoutMs } : undefined
    await kilo.runKilo(renderPrompt(template, phase, next), config, config.model, runOptions)
    if (config.switchBranch !== false && phase.branch) {
      const current = await git.currentBranch()
      if (current !== phase.branch) {
        throw new Error(
          `сессия по issue #${next.number} переключила ветку: ожидалась ${phase.branch}, текущая ${current}`,
        )
      }
    }
    state.count++
    saveState()

    const closeMode = resolveCloseMode(config)
    if (closeMode === "after-run") {
      const closed = await github.ensureIssueClosed(next, phase, true)
      if (closed) await notifyIssueClosed(next, Math.max(0, issues.length - 1))
      return "next"
    }

    const closed = await github.ensureIssueClosed(next, phase, false)
    if (closed) {
      await notifyIssueClosed(next, Math.max(0, issues.length - 1))
      return "next"
    }
    state.pendingIssues = [...(state.pendingIssues ?? []), next]
    saveState()
    logger.log(`⏳ Issue #${next.number} будет закрыта после мержа PR (closeMode: after-merge)`)
    return "next"
  }

  context.issue = undefined
  context.pr = undefined
  let merged = false

  if (phase.branch) {
    logger.log(`✅ Фаза ${state.phaseIndex + 1} завершена.`)
    const ensured = await ensurePr(services, phase, config, state.phaseIndex + 1)
    merged = ensured.merged
    const pr = ensured.pr
    if (pr) {
      context.pr = pr.number
      if ((phase.fixEnabled ?? config.fixEnabled) === false) {
        logger.log("🔍 Ревью PR...")
        await runReview(services, pr, phase, config)
      } else {
        await runReviewAndFix(services, pr, phase, config, state)
      }
      if ((phase.finalizeEnabled ?? config.finalizeEnabled) !== false) {
        const finalized = await runFinalize(services, pr, phase, config)
        if (finalized) merged = true
      }
    }
  } else {
    logger.log(`✅ Фаза ${state.phaseIndex + 1} завершена.`)
  }

  const pending = state.pendingIssues ?? []
  if (pending.length > 0) {
    if (merged || !phase.branch) {
      for (const [index, issue] of pending.entries()) {
        const closed = await github.ensureIssueClosed(issue, phase, true)
        if (closed) await notifyIssueClosed(issue, Math.max(0, pending.length - index - 1))
      }
      delete state.pendingIssues
      saveState()
    } else {
      logger.log(
        `⏳ Issues ${pending.map((issue) => `#${issue.number}`).join(", ")} останутся открытыми до мержа PR (closeMode: after-merge)`,
      )
    }
  }

  await notifier.notify("phase", {
    project,
    phase: state.phaseIndex + 1,
    milestone: phase.milestone,
  })

  state.fixAttempts = 0
  state.fixPendingReview = false

  state.phaseIndex++
  state.count = 0
  saveState()
  return "next"
}

export type RuntimeOptions = {
  directory: string
  env: NodeJS.ProcessEnv
  logger: Logger
  platform: NodeJS.Platform
  homeDir: string
  pid: number
  hostname?: string
  now?: () => Date
  registerSignals?: (handler: (signal: string) => void) => () => void
  execFile?: ExecFile
  spawn?: SpawnFn
  isProcessAlive?: (pid: number) => boolean
  readDir?: (path: string) => string[]
  exists?: (path: string) => boolean
  notifierFactory?: NotifierFactory
  stateStore?: StateStore
  lock?: Lock
  git?: Git
  github?: GitHub
  kilo?: Kilo
  skipPreflight?: boolean
}

export type RunLoopOptions = {
  resetProgress?: boolean
  logStart?: boolean
  once?: boolean
  phaseIndex?: number
}

export type Runtime = {
  readConfig: () => Config | null
  readState: () => State
  resolveMilestone: (raw: string) => Promise<MilestoneRef>
  renderPrompt: (
    template: string,
    phase: Phase,
    issue?: { number: number; title?: string },
    options?: { baseBranch?: string },
  ) => string
  runLoop: (options?: RunLoopOptions) => Promise<RunLoopResult>
}

export const nodeExecFile: ExecFile = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const env = options.env ?? process.env
    const resolved = resolveExecutable(command, env)
    const useShell = resolved.shell
    const execCommand = useShell
      ? [resolved.command, ...args].map(quoteForShell).join(" ")
      : resolved.command
    const execArgs = useShell ? [] : args
    execFile(
      execCommand,
      execArgs,
      {
        cwd: options.cwd,
        timeout: options.timeout,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        shell: useShell,
        env,
      },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${command}: ${error.message}${stderr ? `\n${stderr}` : ""}`))
        else resolve(stdout)
      },
    )
  })

const nodeSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, options) as unknown as ReturnType<SpawnFn>

const noopNotifierFactory: NotifierFactory = () => ({
  async notify(): Promise<boolean> {
    return false
  },
})

export function createRuntime(options: RuntimeOptions): Runtime {
  const { directory, env, logger } = options
  const now = options.now ?? (() => new Date())
  const execFileAdapter = options.execFile ?? nodeExecFile
  const spawnAdapter = options.spawn ?? nodeSpawn
  const git = options.git ?? createGit(directory, execFileAdapter)
  const github = options.github ?? createGitHub(directory, execFileAdapter, logger)
  const kilo =
    options.kilo ??
    createKilo({
      directory,
      env,
      logger,
      execFile: execFileAdapter,
      spawn: spawnAdapter,
      platform: options.platform,
      homeDir: options.homeDir,
      readDir: options.readDir,
      exists: options.exists,
    })
  const notifierFactory = options.notifierFactory ?? noopNotifierFactory
  const loggedWarnings = new Set<string>()
  const stateStores = new Map<string, StateStore>()

  function loadConfigResult() {
    return loadConfig(directory, env, { homeDir: options.homeDir })
  }

  function loadCurrentConfig(): Config | null {
    const loaded = loadConfigResult()
    if (loaded.status === "missing") return null
    if (loaded.status === "invalid") throw new ConfigError(loaded.errors, loaded.file)
    for (const warning of loaded.warnings) {
      if (loggedWarnings.has(warning)) continue
      loggedWarnings.add(warning)
      logger.log(`⚠️ ${warning}`)
    }
    return loaded.config
  }

  function stateStoreFor(config: Config | null): StateStore {
    if (options.stateStore) return options.stateStore
    const stateDirectory = resolveStateDir(directory, config)
    let store = stateStores.get(stateDirectory)
    if (!store) {
      store = createStateStore(directory, config)
      stateStores.set(stateDirectory, store)
    }
    return store
  }

  function readConfig(): Config | null {
    try {
      return loadCurrentConfig()
    } catch {
      return null
    }
  }

  async function runLoop(loopOptions: RunLoopOptions = {}): Promise<RunLoopResult> {
    const resetProgress = loopOptions.resetProgress === true
    let config = loadCurrentConfig()
    if (!config?.active) return { status: "inactive" }

    const stateStore = stateStoreFor(config)
    const stateDirectory = resolveStateDir(directory, config)
    const lock =
      options.lock ??
      createLock({
        file: lockFile(directory, stateDirectory),
        pid: options.pid,
        hostname: options.hostname,
        ttlMs: (config.lockTtlMinutes ?? DEFAULT_LOCK_TTL_MINUTES) * 60_000,
        now,
        isProcessAlive: options.isProcessAlive,
      })

    if (!lock.acquire()) {
      return { status: "locked", pid: lock.info()?.pid ?? null }
    }

    const state = stateStore.read()
    const notifier = notifierFactory({
      getConfig: () => config,
      state,
      saveState: () => stateStore.save(state),
      log: (message) => logger.log(message),
    })
    const context: RunContext = {}
    const project = basename(directory)
    let lockReleased = false
    const releaseLock = (): void => {
      if (lockReleased) return
      lockReleased = true
      lock.release()
    }
    let unregisterSignals: (() => void) | undefined

    try {
      unregisterSignals = options.registerSignals?.((signal) => {
        logger.log(`⛔ Получен ${signal}: снимаем lock`)
        releaseLock()
      })

      if (options.skipPreflight !== true) {
        const preflight = await runPreflight({
          directory,
          execFile: execFileAdapter,
          kilo,
        })
        if (!preflight.ok) {
          throw new Error(`Проверка окружения не пройдена:\n- ${preflight.failures.join("\n- ")}`)
        }
      }

      if (config.switchBranch !== false && (await git.isDirty())) {
        throw new Error(
          "нельзя запустить цикл: в рабочем дереве есть незакоммиченные изменения (switchBranch=true)",
        )
      }

      if (resetProgress) {
        const telegramSent = state.telegramSent
        state.count = 0
        state.phaseIndex = 0
        state.fixAttempts = 0
        state.fixPendingReview = false
        state.telegramSent = telegramSent
        stateStore.save(state)
      }

      if (loopOptions.phaseIndex !== undefined) {
        const target = loopOptions.phaseIndex
        if (!Number.isInteger(target) || target < 0) {
          throw new Error("phaseIndex должен быть неотрицательным целым числом")
        }
        state.phaseIndex = target
        state.count = 0
        state.fixAttempts = 0
        state.fixPendingReview = false
        stateStore.save(state)
      }

      const startPhase = currentPhase(config, state)
      await notifier.notify("start", {
        project,
        phase: state.phaseIndex + 1,
        milestone: startPhase?.milestone ?? config.milestone ?? "",
        branch: startPhase?.branch ?? config.branch ?? "",
      })
      if (loopOptions.logStart === true) {
        logger.log(
          startPhase
            ? `🚀 Запускаем Ralph для milestone: ${startPhase.milestone}`
            : "🎉 Все фазы завершены.",
        )
      }

      const services: LoopServices = {
        directory,
        logger,
        git,
        github,
        kilo,
        stateStore,
        notifier,
      }
      const maxSteps = loopOptions.once ? 1 : config.maxSteps ?? 100
      for (let step = 0; step < maxSteps; step++) {
        const fresh = loadCurrentConfig()
        if (!fresh?.active) {
          logger.log("ralph: остановлено, active=false")
          await notifier.notify("stop", { project, phase: state.phaseIndex + 1 })
          return { status: "stopped" }
        }
        config = fresh

        const result = await runStep(services, config, state, context)
        if (result === "done") return { status: "done" }
        if (result === "limit") return { status: "limit" }
        if (loopOptions.once) return { status: "once" }
      }
      return { status: "maxSteps" }
    } catch (error) {
      await notifier.notify("error", {
        project,
        reason: errorMessage(error),
        phase: state.phaseIndex + 1,
        issue: context.issue,
        pr: context.pr,
      })
      logger.log(`💥 ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      throw error
    } finally {
      unregisterSignals?.()
      releaseLock()
    }
  }

  return {
    readConfig,
    readState: () => {
      let config: Config | null = null
      try {
        config = loadCurrentConfig()
      } catch {
        config = null
      }
      return stateStoreFor(config).read()
    },
    resolveMilestone: (raw) => github.resolveMilestone(raw),
    renderPrompt: (template, phase, issue, promptOptions) =>
      renderPrompt(template, phase, issue, promptOptions),
    runLoop,
  }
}
