export type Phase = {
  milestone: string
  branch?: string
  fixEnabled?: boolean
  finalizeEnabled?: boolean
}

export type CloseMode = "after-run" | "after-merge"

export type Config = {
  configVersion?: number
  active?: boolean
  stateDir?: string
  baseBranch?: string
  lockTtlMinutes?: number
  runTimeoutMs?: number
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
  closeMode?: CloseMode
  switchBranch?: boolean
}

export type State = {
  version: number
  count: number
  phaseIndex: number
  fixAttempts: number
  fixPendingReview: boolean
  telegramSent: string[]
  pendingIssues?: Issue[]
}

export type Issue = {
  number: number
  title: string
  url: string
}

export type PrInfo = {
  number: number
  url: string
  state: string
}

export type Verdict = "approve" | "changes" | "unknown"

export type RunContext = {
  issue?: number
  pr?: number
}

export type RunStepResult = "next" | "done" | "limit"

export type RunLoopResult =
  | { status: "inactive" }
  | { status: "locked"; pid: number | null }
  | { status: "done" }
  | { status: "limit" }
  | { status: "stopped" }
  | { status: "once" }
  | { status: "maxSteps" }

export type Logger = {
  log: (message: string) => void
  raw: (text: string) => void
}

export type NotifierEventName =
  | "start"
  | "issue"
  | "phase"
  | "pr"
  | "review"
  | "fix"
  | "error"
  | "limit"
  | "done"
  | "stop"

export type NotifierPayload = Record<string, unknown>

export type Notifier = {
  notify: (event: NotifierEventName, data?: NotifierPayload) => Promise<boolean>
}

export type NotifierFactoryOptions = {
  getConfig: () => Config | null | undefined
  state: State
  saveState: () => void
  log: (message: string) => void
}

export type NotifierFactory = (options: NotifierFactoryOptions) => Notifier

export type ExecFileOptions = {
  cwd?: string
  timeout?: number
  env?: NodeJS.ProcessEnv
}

export type ExecFile = (
  command: string,
  args: string[],
  options?: ExecFileOptions,
) => Promise<string>
