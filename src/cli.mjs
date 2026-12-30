#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createTelegramNotifier } from './ralph-telegram.mjs';

const dirIndex = process.argv.indexOf('--dir');
if (dirIndex >= 0 && !process.argv[dirIndex + 1]) {
  console.error('--dir требует путь к каталогу проекта');
  process.exit(1);
}
const root = resolve(dirIndex >= 0 ? process.argv[dirIndex + 1] : process.cwd());
const stateDir = join(root, '.agents');
const counterPath = join(stateDir, 'ralph.iterations.json');
const lockPath = join(stateDir, 'ralph.lock');
const logPath = join(stateDir, 'ralph.log');
const dryRun = process.argv.includes('--dry-run');
const DEFAULT_MAX_REPEATED_TOOL_CALLS = 4;
const DEFAULT_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_FIX_MAX_ITERATIONS = 3;
const DEFAULT_FIX_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_FINALIZE_TIMEOUT_MS = 30 * 60 * 1000;

const DEFAULT_PR_PROMPT =
  "Создай PR из ветки {branch} в main с названием 'feat: {milestone}'. Если PR для этой ветки уже открыт, не создавай дубликат — сообщи его номер и URL.";

const DEFAULT_REVIEW_PROMPT = [
  'Проведи code review PR #{pr} ({url}) из ветки {branch} в main.',
  '',
  'Ограничения:',
  '- Только чтение и публикация отзыва: не меняй файлы, не коммить и не пуш.',
  '- Номер PR уже известен: #{pr}. Не ищи его через gh pr list.',
  '- Не повторяй одинаковые команды: если вызов упал, исправь его или сообщи об ошибке; максимум 2 попытки.',
  '- Все файлы — UTF-8: текст отзыва создай инструментом write и публикуй из этого файла через `gh api --input` или `gh pr review --body-file`, не перекодируя его.',
  '- В PowerShell не используй `Get-Content`/`Set-Content`/`Out-File`/`>` без `-Encoding UTF8` — они ломают кириллицу.',
  '- Не запускай тесты и проверки: `npm test`, `npm run ci`, `npm run typecheck`, `npm run lint`, `npm run format:check` — они уже прогонялись pre-push и в CI. Оценивай код чтением; для статуса CI достаточно `gh pr checks {pr}`.',
  '- Не выводи дифф целиком: сначала `gh pr diff {pr} --name-only`, затем диффы по путям `git diff main...HEAD -- <path>` (или читай изменённые файлы).',
  '',
  'Порядок:',
  '1. Получи список изменённых файлов: gh pr diff {pr} --name-only',
  '2. Изучи диффы по файлам, PRD/план фазы в docs/ и релевантные исходники и тесты.',
  '3. Проверь архитектуру, безопасность, производительность, обработку ошибок, тесты и соответствие PRD.',
  '4. Опубликуй отзыв: gh pr review {pr} --comment --body-file <file>',
  '   Если gh pr review недоступен — gh pr comment {pr} --body-file <file>.',
  '   В теле отзыва отдельной строкой укажи итог:',
  '   RALPH_REVIEW_VERDICT: APPROVE — если PR готов к мержу, критических и важных замечаний нет;',
  '   RALPH_REVIEW_VERDICT: CHANGES_REQUESTED — если есть критические или важные замечания.',
  '5. В конце выведи отдельной строкой: REVIEW_POSTED: <url отзыва>.',
].join('\n');

const DEFAULT_FIX_PROMPT = [
  'В PR #{pr} ({url}) из ветки {branch} в main опубликовано code review с замечаниями.',
  'Исправь замечания из последнего отзыва — это попытка {iteration} из {maxIterations}.',
  '',
  'Ограничения:',
  '- Работай только в ветке {branch}; не создавай новых веток и PR.',
  '- Не публикуй code review и не комментируй PR: повторное ревью запустит цикл.',
  '- Не используй `--no-verify` и не меняй настройки git.',
  '- Не повторяй одинаковые команды: если вызов упал, исправь его или сообщи об ошибке.',
  '- Все файлы — UTF-8: правь их инструментами write/edit, не перезаписывай через PowerShell без `-Encoding UTF8`.',
  '',
  'Порядок:',
  '1. Получи последний отзыв: gh pr view {pr} --json reviews,comments',
  '2. Исправь все критические и важные замечания; мелкие — если это не расширяет скоуп.',
  '3. Прогони проверки: npm run ci (prisma generate, typecheck, тесты, build).',
  '4. Закоммить изменения (Conventional Commits) и запушь в {branch}.',
  '5. В конце выведи отдельной строкой: FIX_COMMITTED: <sha>.',
].join('\n');

const DEFAULT_FINALIZE_PROMPT = [
  'В PR #{pr} прочитай последний code review и исправь мелкие замечания.',
  'Затем закоммить и запушь изменения в ветку этого PR.',
  'После успешного завершения проверок смержи PR.',
  'В конце переключи локальную ветку на main и подтяни последние изменения из удалённого репозитория.',
].join('\n');

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(logPath, `${line}\n`);
  console.log(message);
}

function fail(message) {
  log(`💥 ${message}`);
  process.exit(1);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function configPath() {
  if (process.env.KILO_RALPH_CONFIG) return process.env.KILO_RALPH_CONFIG;
  return (
    [join(stateDir, 'ralph.config.json'), join(root, '.claude', 'ralph.config.json')].find((file) =>
      existsSync(file),
    ) ?? null
  );
}

function readConfig() {
  const file = configPath();
  if (!file) fail('ralph.config.json не найден: ожидается .agents/ralph.config.json');
  const config = readJson(file, null);
  if (!config || typeof config !== 'object') fail(`не удалось прочитать ${file}`);
  return config;
}

function readState() {
  const state = readJson(counterPath, {
    count: 0,
    phaseIndex: 0,
    fixAttempts: 0,
    fixPendingReview: false,
    telegramSent: [],
  });
  if (!Number.isInteger(state.count)) state.count = 0;
  if (!Number.isInteger(state.phaseIndex)) state.phaseIndex = 0;
  if (!Number.isInteger(state.fixAttempts) || state.fixAttempts < 0) state.fixAttempts = 0;
  state.fixPendingReview = state.fixPendingReview === true;
  state.telegramSent = Array.isArray(state.telegramSent)
    ? state.telegramSent.filter((key) => typeof key === 'string')
    : [];
  return state;
}

function saveState(state) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(counterPath, `${JSON.stringify(state, null, 2)}\n`);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function acquireLock() {
  const lock = readJson(lockPath, null);
  if (lock && typeof lock.pid === 'number' && isAlive(lock.pid)) {
    fail(`ralph уже выполняется (pid ${lock.pid}); удалите ${lockPath}, если это не так`);
  }
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
  );
}

function releaseLock() {
  const lock = readJson(lockPath, null);
  if (lock?.pid === process.pid) {
    try {
      unlinkSync(lockPath);
    } catch {
      // lock already gone
    }
  }
}

function execFileAsync(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      args,
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        ...options,
      },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${command}: ${error.message}${stderr ? `\n${stderr}` : ''}`));
        else resolvePromise(stdout);
      },
    );
  });
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value, limit) {
  const text = String(value ?? '')
    .replaceAll(/\s+/g, ' ')
    .trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function logKiloEvent(event) {
  const part = event.part ?? {};
  if (event.type === 'tool_use') {
    const input = part.state?.input ?? {};
    const detail = input.command ?? input.description ?? JSON.stringify(input);
    log(`  🔧 ${part.tool ?? 'tool'}: ${truncate(detail, 300)}`);
    return;
  }
  if (event.type === 'text' && part.text) {
    log(`  💬 ${truncate(part.text, 500)}`);
    return;
  }
  if (event.type === 'error') {
    const message = event.error?.data?.message ?? event.error?.name ?? JSON.stringify(event.error);
    log(`  💥 ${truncate(message, 500)}`);
  }
}

function findPrArgs(branch, state) {
  return [
    'pr',
    'list',
    '--head',
    branch,
    '--state',
    state,
    '--json',
    'number,url,state',
    '--limit',
    '10',
  ];
}

async function findPr(branch, state = 'open') {
  const stdout = await execFileAsync('gh', findPrArgs(branch, state));
  const prs = JSON.parse(stdout);
  return prs[0] ?? null;
}

async function findOpenPr(branch) {
  return findPr(branch, 'open');
}

function timestamp(value) {
  const parsed = Date.parse(value ?? '');
  return Number.isNaN(parsed) ? 0 : parsed;
}

async function prFeedback(prNumber) {
  const stdout = await execFileAsync('gh', [
    'pr',
    'view',
    String(prNumber),
    '--json',
    'reviews,comments,headRefOid',
  ]);
  const data = JSON.parse(stdout);
  const reviews = Array.isArray(data.reviews) ? data.reviews : [];
  const comments = Array.isArray(data.comments) ? data.comments : [];
  return {
    reviews: reviews.length,
    comments: comments.length,
    total: reviews.length + comments.length,
    headOid: data.headRefOid ?? '',
    reviewEntries: reviews.map((review) => ({
      body: review.body ?? '',
      at: timestamp(review.submittedAt),
      state: review.state ?? '',
      commit: review.commit?.oid ?? null,
    })),
    commentEntries: comments.map((comment) => ({
      body: comment.body ?? '',
      at: timestamp(comment.createdAt),
    })),
  };
}

function verdictFromText(text) {
  return /^APPROVE$/i.test(text.trim()) ? 'approve' : 'changes';
}

function parseVerdict(body) {
  const marker = body.match(
    /RALPH_REVIEW_VERDICT\s*:?\s*(APPROVE|NEEDS[_ ]WORK|CHANGES[_ ]REQUESTED|REQUEST[_ ]CHANGES)/i,
  );
  if (marker) return verdictFromText(marker[1]);
  const summaryLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^#{1,6}\s*Итог/i.test(line));
  if (!summaryLine) return 'unknown';
  const approved = /APPROVE/i.test(summaryLine);
  const changes = /REQUEST[_ ]CHANGES|NEEDS[_ ]WORK/i.test(summaryLine);
  if (approved && !changes) return 'approve';
  if (changes && !approved) return 'changes';
  return 'unknown';
}

function parseEntryVerdict(entry) {
  if (entry.state === 'APPROVED') return 'approve';
  if (entry.state === 'CHANGES_REQUESTED') return 'changes';
  return parseVerdict(entry.body);
}

function newestVerdictEntry(reviewEntries, commentEntries) {
  const ordered = [...reviewEntries, ...commentEntries].sort((a, b) => a.at - b.at).reverse();
  for (const entry of ordered) {
    if (parseEntryVerdict(entry) !== 'unknown') return entry;
  }
  return null;
}

function newestVerdict(reviewEntries, commentEntries) {
  const entry = newestVerdictEntry(reviewEntries, commentEntries);
  return entry ? parseEntryVerdict(entry) : null;
}

function verdictLabel(verdict) {
  if (verdict === 'approve') return 'APPROVE';
  if (verdict === 'changes') return 'CHANGES_REQUESTED';
  return 'не определён';
}

function reviewModelCandidates(config) {
  const models = [config.reviewModel, config.reviewFallbackModel, config.model].filter(
    (model) => typeof model === 'string' && model.trim(),
  );
  const unique = [...new Set(models)];
  return unique.length > 0 ? unique : [undefined];
}

function buildReviewPrompt(config, pr, phase) {
  return renderPrompt(config.reviewPrompt ?? DEFAULT_REVIEW_PROMPT, phase)
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url);
}

function buildFixPrompt(config, pr, phase, iteration) {
  const maxIterations = config.fixMaxIterations ?? DEFAULT_FIX_MAX_ITERATIONS;
  return renderPrompt(config.fixPrompt ?? DEFAULT_FIX_PROMPT, phase)
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url)
    .replace(/\{iteration\}/g, () => String(iteration))
    .replace(/\{maxIterations\}/g, () => String(maxIterations));
}

function buildFinalizePrompt(config, pr, phase) {
  return renderPrompt(config.finalizePrompt ?? DEFAULT_FINALIZE_PROMPT, phase)
    .replace(/\{pr\}/g, () => String(pr.number))
    .replace(/\{url\}/g, () => pr.url);
}

function versionOf(directory) {
  const match = directory.match(/kilo-code-(\d+)\.(\d+)\.(\d+)/);
  if (!match) return 0;
  return Number(match[1]) * 1e6 + Number(match[2]) * 1e3 + Number(match[3]);
}

function resolveKilo() {
  if (process.env.KILO_BIN) return process.env.KILO_BIN;

  const binary = process.platform === 'win32' ? 'kilo.exe' : 'kilo';
  const candidates = [];
  for (const base of [
    join(homedir(), '.vscode', 'extensions'),
    join(homedir(), '.vscode-insiders', 'extensions'),
  ]) {
    let entries;
    try {
      entries = readdirSync(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith('kilocode.kilo-code-')) continue;
      const candidate = join(base, entry, 'bin', binary);
      if (existsSync(candidate)) candidates.push(candidate);
    }
  }

  candidates.sort((a, b) => versionOf(a) - versionOf(b));
  return candidates.at(-1) ?? (process.platform === 'win32' ? 'kilo.cmd' : 'kilo');
}

function quoteForShell(arg) {
  return /[\s"&|<>^]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg;
}

function runKilo(prompt, config, model, options = {}) {
  const { json = false, detectLoop = false, timeoutMs = 0 } = options;
  const bin = resolveKilo();
  const args = ['run', prompt, '--dir', root];
  if (model) args.push('--model', model);
  if (config.agent) args.push('--agent', config.agent);
  if (config.autoApprove !== false) args.push('--auto');
  if (json) args.push('--format', 'json');

  log(`→ kilo run${model ? ` (${model})` : ''}: ${prompt}`);

  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  const command = useShell ? [bin, ...args].map(quoteForShell).join(' ') : bin;
  const commandArgs = useShell ? [] : args;

  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: root,
      stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      shell: useShell,
      env: { ...process.env, KILO_RALPH_CHILD: '1' },
    });

    let settled = false;
    let aborted = null;
    let timer = null;
    const recentToolCalls = [];

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback(value);
    };

    const abort = (reason) => {
      if (aborted) return;
      aborted = reason;
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      }
      child.kill();
    };

    if (timeoutMs > 0) {
      timer = setTimeout(
        () => abort(`превышен таймаут ${Math.round(timeoutMs / 1000)} с`),
        timeoutMs,
      );
    }

    if (json) {
      const stdout = createInterface({ input: child.stdout });
      stdout.on('line', (line) => {
        if (!line.trim()) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          log(`  ${line}`);
          return;
        }

        logKiloEvent(event);

        if (!detectLoop || event.type !== 'tool_use') return;
        const part = event.part ?? {};
        const input = part.state?.input ?? {};
        const signature = `${part.tool}:${typeof input.command === 'string' ? input.command : JSON.stringify(input)}`;
        recentToolCalls.push(signature);
        const limit = config.maxRepeatedToolCalls ?? DEFAULT_MAX_REPEATED_TOOL_CALLS;
        const repeats = recentToolCalls.filter((item) => item === signature).length;
        if (repeats >= limit) {
          abort(`повторяющийся tool-call ${part.tool ?? 'tool'} (${repeats} раза)`);
        }
      });

      const stderr = createInterface({ input: child.stderr });
      stderr.on('line', (line) => {
        if (line.trim()) log(`  ${line}`);
      });
    }

    child.on('error', (error) => finish(reject, error));
    child.on('exit', (code, signal) => {
      const result = code ?? (signal ? 1 : 0);
      if (aborted) {
        log(`⛔ kilo run остановлен: ${aborted}`);
        finish(reject, new Error(`kilo run остановлен: ${aborted}`));
        return;
      }
      log(`← kilo run exited with ${result}`);
      if (result === 0) finish(resolvePromise);
      else finish(reject, new Error(`kilo run exited with ${result}`));
    });
  });
}

function currentPhase(config, state) {
  if (Array.isArray(config.phases)) return config.phases[state.phaseIndex] ?? null;
  if (state.phaseIndex > 0) return null;
  return { milestone: config.milestone ?? '', branch: config.branch };
}

function renderPrompt(template, phase, issue) {
  return template
    .replaceAll('{milestone}', phase.milestone ?? '')
    .replaceAll('{branch}', phase.branch ?? '')
    .replaceAll('{issue}', issue ? String(issue.number) : '')
    .replaceAll('{title}', issue?.title ?? '');
}

async function currentRepo() {
  const stdout = await execFileAsync('gh', [
    'repo',
    'view',
    '--json',
    'nameWithOwner',
    '--jq',
    '.nameWithOwner',
  ]);
  return stdout.trim();
}

async function resolveMilestone(raw) {
  const value = String(raw ?? '').trim();
  if (!value) throw new Error('milestone не задан в ralph.config.json');

  const url = value.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/milestone\/(\d+)\/?$/);
  const number = url ? url[3] : /^\d+$/.test(value) ? value : null;
  if (!number) return value;

  const repo = url ? `${url[1]}/${url[2]}` : await currentRepo();
  const title = await execFileAsync('gh', [
    'api',
    `repos/${repo}/milestones/${number}`,
    '--jq',
    '.title',
  ]);
  return title.trim();
}

async function listIssues(milestone) {
  const stdout = await execFileAsync('gh', [
    'issue',
    'list',
    '--milestone',
    milestone,
    '--state',
    'open',
    '--json',
    'number,title,url',
    '--limit',
    '1000',
  ]);
  return JSON.parse(stdout).sort((a, b) => a.number - b.number);
}

async function ensureIssueClosed(issue, phase, close) {
  const state = await execFileAsync('gh', [
    'issue',
    'view',
    String(issue.number),
    '--json',
    'state',
    '--jq',
    '.state',
  ]);
  // The issue was picked from the open list, so a closed state here means it was
  // closed during the step — by the agent or by this loop. Both count as closed.
  if (state.trim().toUpperCase() !== 'OPEN') {
    log(`Issue #${issue.number} уже закрыта`);
    return true;
  }
  if (!close) return false;

  const comment = `Реализовано автоматически (ralph, ветка ${phase.branch ?? '—'}).`;
  await execFileAsync('gh', ['issue', 'close', String(issue.number), '--comment', comment]);
  log(`✅ Issue #${issue.number} закрыта`);
  return true;
}

async function ensureBranch(phase, config) {
  if (config.switchBranch === false || !phase.branch) return;

  const branch = phase.branch;
  const current = (await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (current === branch) return;

  const dirty = (
    await execFileAsync('git', ['status', '--porcelain', '--untracked-files=no'])
  ).trim();
  if (dirty) throw new Error(`нельзя переключиться на ${branch}: есть незакоммиченные изменения`);

  const exists = (ref) =>
    execFileAsync('git', ['rev-parse', '--verify', '--quiet', ref]).then(
      () => true,
      () => false,
    );

  if ((await exists(`refs/heads/${branch}`)) || (await exists(`refs/remotes/origin/${branch}`))) {
    await execFileAsync('git', ['checkout', branch]);
  } else {
    await execFileAsync('git', ['checkout', '-b', branch]);
  }
  log(`🌿 Переключено на ветку ${branch}`);
}

async function ensurePr(phase, config, phaseNumber, notifier) {
  const existing = await findOpenPr(phase.branch);
  if (existing) {
    log(`ℹ️ PR уже существует: #${existing.number} ${existing.url}`);
    return existing;
  }

  const closed = await findPr(phase.branch, 'all');
  if (closed?.state === 'MERGED') {
    log(`ℹ️ PR #${closed.number} уже merged; создание PR и ревью пропускаем.`);
    return null;
  }

  log(`Создаём PR для ветки ${phase.branch}...`);
  await runKilo(
    renderPrompt(config.prPrompt ?? DEFAULT_PR_PROMPT, phase),
    config,
    config.reviewModel ?? config.model,
  );

  const created = await findOpenPr(phase.branch);
  if (!created) throw new Error(`PR для ветки ${phase.branch} не найден после создания`);
  await notifier.notify('pr', {
    project: basename(root),
    phase: phaseNumber,
    number: created.number,
    url: created.url,
  });
  return created;
}

async function prState(prNumber) {
  const stdout = await execFileAsync('gh', [
    'pr',
    'view',
    String(prNumber),
    '--json',
    'state',
    '--jq',
    '.state',
  ]);
  return stdout.trim().toUpperCase();
}

async function existingVerdict(prNumber) {
  const feedback = await prFeedback(prNumber);
  return newestVerdict(feedback.reviewEntries, feedback.commentEntries);
}

async function runReview(pr, phase, config, notifier, options = {}) {
  if (!pr) return 'approve';

  const { force = false } = options;
  const before = await prFeedback(pr.number);
  if (!force && before.total > 0) {
    log(
      `ℹ️ В PR #${pr.number} уже есть отзывы (reviews: ${before.reviews}, comments: ${before.comments}); повторное ревью не требуется.`,
    );
    return 'unknown';
  }
  if (force && before.total > 0) log(`🔍 Публикуем повторное ревью PR #${pr.number}...`);

  let lastError = null;
  for (const [index, model] of reviewModelCandidates(config).entries()) {
    if (index > 0) log(`🔁 Повторное ревью на ${model ?? 'модели по умолчанию'}...`);

    let runError = null;
    try {
      await runKilo(buildReviewPrompt(config, pr, phase), config, model, {
        json: true,
        detectLoop: true,
        timeoutMs: config.reviewTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
      });
    } catch (error) {
      runError = error;
      log(`⚠️ kilo run ревью завершился ошибкой: ${errorMessage(error)}`);
    }

    const after = await prFeedback(pr.number);
    if (after.total > before.total) {
      log(
        `✅ Code review опубликован для PR #${pr.number}: reviews ${before.reviews}→${after.reviews}, comments ${before.comments}→${after.comments}`,
      );
      const verdict =
        newestVerdict(
          after.reviewEntries.slice(before.reviews),
          after.commentEntries.slice(before.comments),
        ) ?? 'unknown';
      log(`📝 Вердикт ревью PR #${pr.number}: ${verdictLabel(verdict)}`);
      await notifier.notify('review', {
        project: basename(root),
        pr: pr.number,
        url: pr.url,
        verdict: verdictLabel(verdict),
        reviewCount: after.total,
      });
      return verdict;
    }

    lastError = runError ?? new Error('в PR не появилось ни review, ни комментария');
    log(`⚠️ Ревью не опубликовано: ${errorMessage(lastError)}`);
  }

  throw new Error(`Code review для PR #${pr.number} не опубликован: ${errorMessage(lastError)}`);
}

async function headSha() {
  return (await execFileAsync('git', ['rev-parse', 'HEAD'])).trim();
}

async function runFix(pr, phase, config, iteration, notifier) {
  const branch = phase.branch;
  if (!branch) throw new Error('fixEnabled: у фазы не задана branch');

  const before = await headSha();
  await runKilo(
    buildFixPrompt(config, pr, phase, iteration),
    config,
    config.fixModel ?? config.reviewModel ?? config.model,
    {
      json: true,
      detectLoop: true,
      timeoutMs: config.fixTimeoutMs ?? DEFAULT_FIX_TIMEOUT_MS,
    },
  );

  const currentBranch = (await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (currentBranch !== branch) {
    throw new Error(
      `сессия исправлений переключила ветку: ожидалась ${branch}, текущая ${currentBranch}`,
    );
  }

  const dirty = (
    await execFileAsync('git', ['status', '--porcelain', '--untracked-files=no'])
  ).trim();
  if (dirty) throw new Error(`после исправлений остались незакоммиченные изменения:\n${dirty}`);

  const head = await headSha();
  if (head === before) throw new Error('сессия исправлений не создала новых коммитов');

  const remoteLine = (
    await execFileAsync('git', ['ls-remote', '--heads', 'origin', branch])
  ).trim();
  const remoteSha = remoteLine.split(/\s+/)[0] ?? '';
  if (remoteSha !== head) {
    throw new Error(`исправления не запушены в origin/${branch} (HEAD ${head.slice(0, 7)})`);
  }

  log(`✅ Исправления закоммичены и запушены: ${head.slice(0, 7)}`);
  await notifier.notify('fix', {
    project: basename(root),
    pr: pr.number,
    url: pr.url,
    iteration,
    maxIterations: config.fixMaxIterations ?? DEFAULT_FIX_MAX_ITERATIONS,
    sha: head.slice(0, 7),
  });
}

async function runReviewAndFix(pr, phase, config, state, notifier) {
  const maxFix = config.fixMaxIterations ?? DEFAULT_FIX_MAX_ITERATIONS;

  const feedback = await prFeedback(pr.number);
  const lastEntry = newestVerdictEntry(feedback.reviewEntries, feedback.commentEntries);
  const existing = lastEntry ? parseEntryVerdict(lastEntry) : null;
  if (existing === 'approve') {
    state.fixAttempts = 0;
    state.fixPendingReview = false;
    saveState(state);
    log(`ℹ️ PR #${pr.number} уже одобрен (APPROVE); повторное ревью не требуется.`);
    return 'approve';
  }

  const reviewedHead = lastEntry?.commit ?? null;
  const reviewMatchesHead =
    reviewedHead !== null && feedback.headOid !== '' && reviewedHead === feedback.headOid;

  let verdict;
  if (existing === 'changes' && reviewMatchesHead) {
    log(
      `ℹ️ Используем последний отзыв PR #${pr.number} (CHANGES_REQUESTED) для текущего HEAD ${feedback.headOid.slice(0, 7)}; повторное ревью не требуется.`,
    );
    verdict = 'changes';
  } else {
    if (existing === 'changes') {
      log(
        `🔍 После последнего отзыва PR #${pr.number} появились новые коммиты (HEAD ${feedback.headOid.slice(0, 7)}); запускаем повторное ревью.`,
      );
    } else {
      log('🔍 Ревью PR...');
    }
    verdict = await runReview(pr, phase, config, notifier, { force: true });
    state.fixPendingReview = false;
    saveState(state);
  }

  while (verdict !== 'approve') {
    if (verdict === 'unknown') {
      throw new Error(
        `не удалось определить вердикт ревью PR #${pr.number}: добавьте в reviewPrompt требование строки RALPH_REVIEW_VERDICT: APPROVE|CHANGES_REQUESTED`,
      );
    }
    if (state.fixAttempts >= maxFix) {
      throw new Error(
        `PR #${pr.number} не готов к мержу после ${maxFix} раундов исправлений; нужен ручной разбор`,
      );
    }

    state.fixAttempts++;
    state.fixPendingReview = true;
    saveState(state);
    log(`🛠 Раунд исправлений ${state.fixAttempts}/${maxFix} для PR #${pr.number}...`);
    await runFix(pr, phase, config, state.fixAttempts, notifier);
    log('🔍 Повторное ревью PR...');
    verdict = await runReview(pr, phase, config, notifier, { force: true });
    state.fixPendingReview = false;
    saveState(state);
  }

  state.fixAttempts = 0;
  saveState(state);
  log(`✅ PR #${pr.number} готов к мержу (APPROVE).`);
  return 'approve';
}

async function runFinalize(pr, phase, config) {
  const branch = phase.branch;
  if (!branch) throw new Error('finalizeEnabled: у фазы не задана branch');

  const verdict = await existingVerdict(pr.number);
  if (verdict !== 'approve') {
    log(
      `⏭ Финальный промпт пропущен: последний вердикт ревью PR #${pr.number} — ${verdictLabel(verdict ?? 'unknown')}`,
    );
    return;
  }

  log(`🏁 Финальный промпт для PR #${pr.number}: мелкие правки, merge и обновление main...`);
  await runKilo(
    buildFinalizePrompt(config, pr, phase),
    config,
    config.finalizeModel ?? config.reviewModel ?? config.model,
    {
      json: true,
      detectLoop: true,
      timeoutMs: config.finalizeTimeoutMs ?? DEFAULT_FINALIZE_TIMEOUT_MS,
    },
  );

  const state = await prState(pr.number);
  if (state !== 'MERGED') {
    throw new Error(
      `финальный промпт не смержил PR #${pr.number}: состояние ${state || 'неизвестно'}`,
    );
  }

  const currentBranch = (await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (currentBranch !== 'main') {
    throw new Error(`после финального промпта текущая ветка ${currentBranch}, ожидалась main`);
  }

  const dirty = (
    await execFileAsync('git', ['status', '--porcelain', '--untracked-files=no'])
  ).trim();
  if (dirty) {
    throw new Error(`после финального промпта остались незакоммиченные изменения:\n${dirty}`);
  }

  log(`✅ PR #${pr.number} смержен, локальный main обновлён.`);
}

async function runStep(config, state, notifier, context) {
  const rawPhase = currentPhase(config, state);
  if (!rawPhase) {
    log('🎉 Все фазы завершены.');
    await notifier.notify('done', { project: basename(root), phase: state.phaseIndex });
    return 'done';
  }

  const maxIterations = config.maxIterations ?? 10;
  if (state.count >= maxIterations) {
    state.count = 0;
    saveState(state);
    log(`⛔ Лимит итераций (${maxIterations}) достигнут.`);
    await notifier.notify('limit', {
      project: basename(root),
      phase: state.phaseIndex + 1,
      limit: maxIterations,
    });
    return 'limit';
  }

  await ensureBranch(rawPhase, config);

  const milestone = await resolveMilestone(rawPhase.milestone);
  const phase = { ...rawPhase, milestone };
  const issues = await listIssues(milestone);

  if (issues.length > 0) {
    state.count++;
    saveState(state);

    const next = issues[0];
    context.issue = next.number;
    context.pr = undefined;
    log(
      `🔄 Фаза ${state.phaseIndex + 1} — Итерация ${state.count}/${maxIterations} — Issue #${next.number}: ${next.title}`,
    );
    log(`📋 Осталось: ${issues.length}`);

    const template = config.prompt ?? config.propmt ?? '';
    if (!template.trim()) throw new Error('prompt не задан в ralph.config.json');

    await runKilo(renderPrompt(template, phase, next), config, config.model);
    const closed = await ensureIssueClosed(next, phase, config.closeIssues !== false);
    if (closed) {
      await notifier.notify('issue', {
        project: basename(root),
        phase: state.phaseIndex + 1,
        number: next.number,
        title: next.title,
        url: next.url,
        remaining: Math.max(0, issues.length - 1),
      });
    }
    return 'next';
  }

  context.issue = undefined;
  context.pr = undefined;

  if (phase.branch) {
    log(`✅ Фаза ${state.phaseIndex + 1} завершена.`);
    const pr = await ensurePr(phase, config, state.phaseIndex + 1, notifier);
    if (pr) {
      context.pr = pr.number;
      if ((phase.fixEnabled ?? config.fixEnabled) === false) {
        log('🔍 Ревью PR...');
        await runReview(pr, phase, config, notifier);
      } else {
        await runReviewAndFix(pr, phase, config, state, notifier);
      }
      if ((phase.finalizeEnabled ?? config.finalizeEnabled) !== false) {
        await runFinalize(pr, phase, config);
      }
    }
  } else {
    log(`✅ Фаза ${state.phaseIndex + 1} завершена.`);
  }

  await notifier.notify('phase', {
    project: basename(root),
    phase: state.phaseIndex + 1,
    milestone: phase.milestone,
  });

  state.fixAttempts = 0;
  state.fixPendingReview = false;
  state.phaseIndex++;
  state.count = 0;
  saveState(state);
  return 'next';
}

let activeNotifier = null;
let activeState = null;
const runContext = {};

async function main() {
  let config = readConfig();
  if (!config.active) fail('цикл выключен: поставьте "active": true в .agents/ralph.config.json');

  const state = readState();
  const template = config.prompt ?? config.propmt ?? '';
  if (!template.trim()) fail('prompt не задан в ralph.config.json');

  if (dryRun) {
    const phase = currentPhase(config, state);
    if (!phase) fail('все фазы уже завершены; удалите .agents/ralph.iterations.json');
    const milestone = await resolveMilestone(phase.milestone);
    console.log(`Фаза ${state.phaseIndex + 1}, milestone: ${milestone}`);
    console.log(`Ветка: ${phase.branch ?? '—'}`);
    console.log('Промпт:');
    console.log(renderPrompt(template, { ...phase, milestone }));
    return;
  }

  acquireLock();
  const maxSteps = config.maxSteps ?? 100;
  try {
    const telegramSent = state.telegramSent;
    state.count = 0;
    state.phaseIndex = 0;
    state.fixAttempts = 0;
    state.fixPendingReview = false;
    state.telegramSent = telegramSent;
    saveState(state);

    const notifier = createTelegramNotifier({
      getConfig: () => config,
      state,
      saveState: () => saveState(state),
      log,
    });
    activeNotifier = notifier;
    activeState = state;

    const first = currentPhase(config, state);
    await notifier.notify('start', {
      project: basename(root),
      phase: state.phaseIndex + 1,
      milestone: first?.milestone ?? config.milestone ?? '',
      branch: first?.branch ?? config.branch ?? '',
    });
    log(first ? `🚀 Запускаем Ralph для milestone: ${first.milestone}` : '🎉 Все фазы завершены.');

    for (let step = 0; step < maxSteps; step++) {
      config = readConfig();
      if (!config.active) {
        log('ralph: остановлено, active=false');
        await notifier.notify('stop', {
          project: basename(root),
          phase: state.phaseIndex + 1,
        });
        break;
      }

      const result = await runStep(config, state, notifier, runContext);
      if (result !== 'next') break;
    }
  } finally {
    releaseLock();
  }
}

main().catch(async (error) => {
  if (activeNotifier) {
    await activeNotifier.notify('error', {
      project: basename(root),
      reason: errorMessage(error),
      phase: activeState ? activeState.phaseIndex + 1 : undefined,
      issue: runContext.issue,
      pr: runContext.pr,
    });
  }
  log(`💥 ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
