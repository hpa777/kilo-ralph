import type { Config, Phase } from "./types.js"

export const DEFAULT_BASE_BRANCH = "main"

export const DEFAULT_PR_PROMPT =
  "Создай PR из ветки {branch} в {baseBranch} с названием 'feat: {milestone}'. Если PR для этой ветки уже открыт, не создавай дубликат — сообщи его номер и URL."

export const DEFAULT_REVIEW_PROMPT = [
  "Проведи code review PR #{pr} ({url}) из ветки {branch} в {baseBranch}.",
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

export const DEFAULT_FIX_PROMPT = [
  "В PR #{pr} ({url}) из ветки {branch} в {baseBranch} опубликовано code review с замечаниями.",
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

export const DEFAULT_FINALIZE_PROMPT = [
  "В PR #{pr} прочитай последний code review и исправь мелкие замечания.",
  "Затем закоммить и запушь изменения в ветку этого PR.",
  "После успешного завершения проверок смержи PR.",
  "В конце переключи локальную ветку на main и подтяни последние изменения из удалённого репозитория.",
].join("\n")

export const DEFAULT_FIX_MAX_ITERATIONS = 3

export type RenderPromptOptions = {
  baseBranch?: string
}

export function renderPrompt(
  template: string,
  phase: Phase,
  issue?: { number: number; title?: string },
  options: RenderPromptOptions = {},
): string {
  return template
    .replace(/\{milestone\}/g, () => phase.milestone ?? "")
    .replace(/\{branch\}/g, () => phase.branch ?? "")
    .replace(/\{issue\}/g, () => (issue ? String(issue.number) : ""))
    .replace(/\{title\}/g, () => issue?.title ?? "")
    .replace(/\{baseBranch\}/g, () => options.baseBranch ?? DEFAULT_BASE_BRANCH)
}

export function buildReviewPrompt(
  config: Config,
  pr: { number: number; url: string },
  phase: Phase,
): string {
  return renderPrompt(config.reviewPrompt ?? DEFAULT_REVIEW_PROMPT, phase, undefined, {
    baseBranch: config.baseBranch,
  })
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url)
}

export function buildFixPrompt(
  config: Config,
  pr: { number: number; url: string },
  phase: Phase,
  iteration: number,
): string {
  const maxIterations = config.fixMaxIterations ?? DEFAULT_FIX_MAX_ITERATIONS
  return renderPrompt(config.fixPrompt ?? DEFAULT_FIX_PROMPT, phase, undefined, {
    baseBranch: config.baseBranch,
  })
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url)
    .replace(/\{iteration\}/g, () => String(iteration))
    .replace(/\{maxIterations\}/g, () => String(maxIterations))
}

export function buildFinalizePrompt(
  config: Config,
  pr: { number: number; url: string },
  phase: Phase,
): string {
  return renderPrompt(config.finalizePrompt ?? DEFAULT_FINALIZE_PROMPT, phase, undefined, {
    baseBranch: config.baseBranch,
  })
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url)
}
