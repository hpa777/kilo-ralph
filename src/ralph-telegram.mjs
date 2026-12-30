// Shared Telegram notification core for scripts/ralph.mjs.
//
// The Kilo plugin (.kilo/plugin/ralph.ts) must stay a single self-contained file
// that can be copied into the global plugin directory, so it keeps an identical
// copy of this logic. Keep both copies in sync; the test suite checks that the
// formatted output matches for the same fixtures.

export const TELEGRAM_EVENT_NAMES = [
  'start',
  'issue',
  'phase',
  'pr',
  'review',
  'fix',
  'error',
  'limit',
  'done',
  'stop',
];

const TELEGRAM_MAX_MESSAGE_LENGTH = 3900;
const TELEGRAM_TITLE_LIMIT = 200;
const TELEGRAM_REASON_LIMIT = 500;
const TELEGRAM_TIMEOUT_MS = 10_000;
const TELEGRAM_SENT_LIMIT = 100;

function text(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(value, limit) {
  const valueText = text(value);
  return valueText.length > limit ? `${valueText.slice(0, limit - 3)}...` : valueText;
}

function numberOr(value, fallback) {
  return Number.isInteger(value) ? value : fallback;
}

export function telegramEventsFor(config) {
  if (Array.isArray(config?.telegramEvents)) return config.telegramEvents;
  return TELEGRAM_EVENT_NAMES;
}

export function isTelegramEventEnabled(config, event) {
  return config?.telegramEnabled === true && telegramEventsFor(config).includes(event);
}

export function formatTelegramMessage(event, data = {}) {
  const project = text(data.project) || 'ralph';
  const phase = numberOr(data.phase, 1);
  const url = text(data.url);

  switch (event) {
    case 'start': {
      const milestone = text(data.milestone) || '—';
      const branch = text(data.branch) || '—';
      return `🚀 Ralph ${project}: фаза ${phase}, milestone «${milestone}», ветка ${branch}`;
    }
    case 'issue': {
      const title = truncate(data.title, TELEGRAM_TITLE_LIMIT);
      const remaining = numberOr(data.remaining, 0);
      return `✅ Issue #${numberOr(data.number, 0)} закрыта: ${title}\nОсталось в фазе: ${remaining}${url ? `\n${url}` : ''}`;
    }
    case 'phase': {
      const milestone = text(data.milestone) || '—';
      return `🏁 Фаза ${phase} завершена: ${milestone}`;
    }
    case 'pr':
      return `🔀 PR #${numberOr(data.number, 0)} создан${url ? `\n${url}` : ''}`;
    case 'review': {
      const verdict = text(data.verdict) || 'не определён';
      return `📝 Ревью PR #${numberOr(data.pr, 0)}: ${verdict}${url ? `\n${url}` : ''}`;
    }
    case 'fix': {
      const iteration = numberOr(data.iteration, 0);
      const maxIterations = numberOr(data.maxIterations, 0);
      const sha = text(data.sha) || '—';
      return `🛠 Исправления ${iteration}/${maxIterations}: ${sha}${url ? `\n${url}` : ''}`;
    }
    case 'error': {
      const reason = truncate(data.reason, TELEGRAM_REASON_LIMIT) || 'неизвестная ошибка';
      const context = [];
      if (Number.isInteger(data.phase)) context.push(`фаза ${data.phase}`);
      if (Number.isInteger(data.issue)) context.push(`issue #${data.issue}`);
      if (Number.isInteger(data.pr)) context.push(`PR #${data.pr}`);
      return `💥 Ralph: ошибка: ${reason}${context.length > 0 ? `\nКонтекст: ${context.join(', ')}` : ''}`;
    }
    case 'limit': {
      const limit = numberOr(data.limit, 0);
      return `⛔ Лимит итераций ${limit} в фазе ${phase}`;
    }
    case 'done':
      return `🎉 Ralph: все фазы завершены (${project})`;
    case 'stop':
      return `⏹ Ralph остановлен (active=false), фаза ${phase}`;
    default:
      return `${event}: ${JSON.stringify(data)}`;
  }
}

export function telegramKey(event, data = {}) {
  const phase = numberOr(data.phase, 0);
  switch (event) {
    case 'start':
      return 'start';
    case 'issue':
      return `issue:${phase}:${numberOr(data.number, 0)}`;
    case 'phase':
      return `phase:${phase}:${text(data.milestone)}`;
    case 'pr':
      return `pr:${phase}:${numberOr(data.number, 0)}`;
    case 'review':
      return `review:${numberOr(data.pr, 0)}:${numberOr(data.reviewCount, 0)}`;
    case 'fix':
      return `fix:${numberOr(data.pr, 0)}:${numberOr(data.iteration, 0)}:${text(data.sha)}`;
    case 'error':
      return `error:${phase}:${numberOr(data.issue, 0)}:${numberOr(data.pr, 0)}:${truncate(data.reason, 100)}`;
    case 'limit':
      return `limit:${phase}:${numberOr(data.limit, 0)}`;
    case 'done':
      return `done:${phase}`;
    case 'stop':
      return `stop:${phase}`;
    default:
      return `${event}:${JSON.stringify(data)}`;
  }
}

export function clampTelegramMessage(message) {
  return message.length > TELEGRAM_MAX_MESSAGE_LENGTH
    ? `${message.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH - 3)}...`
    : message;
}

export function telegramErrorClass(error) {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'таймаут';
    if (error.message.includes('таймаут')) return 'таймаут';
    const http = error.message.match(/HTTP\s+(\d{3})/);
    if (http) return `HTTP ${http[1]}`;
  }
  return 'сеть';
}

async function sendTelegramMessage({ token, chatId, message, fetchImpl, timeoutMs }) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error('telegram: таймаут', { cause: error });
    }
    throw new Error(`telegram: ${error instanceof Error ? error.name : 'network'}`, {
      cause: error,
    });
  }

  if (!response.ok) throw new Error(`telegram: HTTP ${response.status}`);

  const body = await response.json().catch(() => null);
  if (body && body.ok === false) throw new Error('telegram: API error');
}

export function createTelegramNotifier(options) {
  const log = options.log ?? (() => {});
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? TELEGRAM_TIMEOUT_MS;
  const state = options.state;
  const processState = options.processState ?? { startSent: false, warnedMissingEnv: false };

  function sentKeys() {
    if (!state) return [];
    if (!Array.isArray(state.telegramSent)) state.telegramSent = [];
    return state.telegramSent;
  }

  function hasSent(key) {
    return sentKeys().includes(key);
  }

  function markSent(key) {
    const keys = sentKeys();
    if (!keys.includes(key)) keys.push(key);
    if (keys.length > TELEGRAM_SENT_LIMIT) keys.splice(0, keys.length - TELEGRAM_SENT_LIMIT);
    options.saveState?.();
  }

  return {
    async notify(event, data = {}) {
      if ((options.env ?? process.env).KILO_RALPH_CHILD === '1') return false;
      if (!isTelegramEventEnabled(options.getConfig(), event)) return false;

      if (event === 'start') {
        if (processState.startSent) return false;
      } else if (hasSent(telegramKey(event, data))) {
        return false;
      }

      const env = options.env ?? process.env;
      const token = text(env.TELEGRAM_BOT_TOKEN);
      const chatId = text(env.TELEGRAM_CHAT_ID);
      if (!token || !chatId) {
        if (!processState.warnedMissingEnv) {
          processState.warnedMissingEnv = true;
          log('telegram: отправка отключена — не заданы TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID');
        }
        return false;
      }

      const message = clampTelegramMessage(formatTelegramMessage(event, data));
      try {
        await sendTelegramMessage({ token, chatId, message, fetchImpl, timeoutMs });
      } catch (error) {
        log(`telegram: не удалось отправить событие ${event}: ${telegramErrorClass(error)}`);
        return false;
      }

      if (event === 'start') processState.startSent = true;
      else markSent(telegramKey(event, data));
      log(`telegram: отправлено событие ${event}`);
      return true;
    },
  };
}
