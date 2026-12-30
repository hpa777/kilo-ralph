import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as shared from '../src/ralph-telegram.mjs';

type EventName = shared.TelegramEventName;

type PluginTelegramApi = {
  formatTelegramMessage: (
    event: shared.TelegramEventName,
    data?: Record<string, unknown>,
  ) => string;
  createTelegramNotifier: typeof shared.createTelegramNotifier;
};

const pluginTelegramPath = join(process.cwd(), 'src', 'index.ts');
const pluginAvailable = existsSync(pluginTelegramPath);
let pluginTelegram: PluginTelegramApi | undefined;

beforeAll(async () => {
  if (!pluginAvailable) {
    return;
  }

  pluginTelegram = (await import(pluginTelegramPath)) as PluginTelegramApi;
});

type FetchResult = {
  status?: number;
  body?: unknown;
  rejectWith?: unknown;
};

function makeFetch(result: FetchResult = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (result.rejectWith !== undefined) throw result.rejectWith;
    const status = result.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => result.body ?? { ok: true },
    } as unknown as Response;
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const env = {
  TELEGRAM_BOT_TOKEN: '123456:test-token-value',
  TELEGRAM_CHAT_ID: '-100500',
} as unknown as NodeJS.ProcessEnv;

type NotifierOptions = {
  config?: shared.TelegramConfig;
  state?: shared.TelegramState;
  fetchResult?: FetchResult;
  envValue?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  processState?: shared.TelegramProcessState;
};

function setup(options: NotifierOptions = {}) {
  const state = options.state ?? { telegramSent: [] };
  const logs: string[] = [];
  const fetchMock = makeFetch(options.fetchResult);
  const config = options.config ?? {
    telegramEnabled: true,
    telegramEvents: [...shared.TELEGRAM_EVENT_NAMES],
  };
  let saves = 0;
  const notifier = shared.createTelegramNotifier({
    getConfig: () => config,
    state,
    saveState: () => {
      saves += 1;
    },
    log: (message) => logs.push(message),
    env: options.envValue ?? env,
    fetchImpl: fetchMock.fn,
    timeoutMs: options.timeoutMs,
    processState: options.processState,
  });
  return { notifier, state, logs, calls: fetchMock.calls, saves: () => saves };
}

const fixtures: Record<EventName, Record<string, unknown>> = {
  start: {
    project: 'iico-integration',
    phase: 2,
    milestone: 'Webhooks',
    branch: 'feat/webhooks',
  },
  issue: {
    project: 'iico-integration',
    phase: 2,
    number: 42,
    title: 'Принимать вебхуки iiko',
    url: 'https://github.com/org/repo/issues/42',
    remaining: 3,
  },
  phase: { project: 'iico-integration', phase: 2, milestone: 'Webhooks' },
  pr: {
    project: 'iico-integration',
    phase: 2,
    number: 15,
    url: 'https://github.com/org/repo/pull/15',
  },
  review: {
    project: 'iico-integration',
    pr: 15,
    url: 'https://github.com/org/repo/pull/15',
    verdict: 'APPROVE',
    reviewCount: 1,
  },
  fix: {
    project: 'iico-integration',
    pr: 15,
    url: 'https://github.com/org/repo/pull/15',
    iteration: 2,
    maxIterations: 3,
    sha: 'abc1234',
  },
  error: {
    project: 'iico-integration',
    phase: 2,
    issue: 42,
    pr: 15,
    reason: 'kilo run exited with 1',
  },
  limit: { project: 'iico-integration', phase: 2, limit: 10 },
  done: { project: 'iico-integration', phase: 2 },
  stop: { project: 'iico-integration', phase: 2 },
};

describe('formatTelegramMessage', () => {
  it('formats every event as plain text with the required content', () => {
    const start = shared.formatTelegramMessage('start', fixtures.start);
    expect(start).toContain('iico-integration');
    expect(start).toContain('фаза 2');
    expect(start).toContain('Webhooks');
    expect(start).toContain('feat/webhooks');

    const issue = shared.formatTelegramMessage('issue', fixtures.issue);
    expect(issue).toContain('#42');
    expect(issue).toContain('Принимать вебхуки iiko');
    expect(issue).toContain('Осталось в фазе: 3');
    expect(issue).toContain('https://github.com/org/repo/issues/42');

    expect(shared.formatTelegramMessage('phase', fixtures.phase)).toBe(
      '🏁 Фаза 2 завершена: Webhooks',
    );
    expect(shared.formatTelegramMessage('pr', fixtures.pr)).toContain('#15');
    expect(shared.formatTelegramMessage('pr', fixtures.pr)).toContain(
      'https://github.com/org/repo/pull/15',
    );
    expect(shared.formatTelegramMessage('review', fixtures.review)).toContain('APPROVE');
    expect(
      shared.formatTelegramMessage('review', { ...fixtures.review, verdict: 'CHANGES_REQUESTED' }),
    ).toContain('CHANGES_REQUESTED');
    expect(shared.formatTelegramMessage('fix', fixtures.fix)).toContain('2/3');
    expect(shared.formatTelegramMessage('fix', fixtures.fix)).toContain('abc1234');
    expect(shared.formatTelegramMessage('error', fixtures.error)).toContain(
      'kilo run exited with 1',
    );
    expect(shared.formatTelegramMessage('error', fixtures.error)).toContain('фаза 2');
    expect(shared.formatTelegramMessage('error', fixtures.error)).toContain('issue #42');
    expect(shared.formatTelegramMessage('error', fixtures.error)).toContain('PR #15');
    expect(shared.formatTelegramMessage('limit', fixtures.limit)).toBe(
      '⛔ Лимит итераций 10 в фазе 2',
    );
    expect(shared.formatTelegramMessage('done', fixtures.done)).toContain('все фазы завершены');
    expect(shared.formatTelegramMessage('stop', fixtures.stop)).toBe(
      '⏹ Ralph остановлен (active=false), фаза 2',
    );
  });

  it.skipIf(!pluginAvailable)('matches the plugin formatter for every event', () => {
    for (const event of shared.TELEGRAM_EVENT_NAMES) {
      expect(pluginTelegram!.formatTelegramMessage(event, fixtures[event])).toBe(
        shared.formatTelegramMessage(event, fixtures[event]),
      );
    }
  });

  it('truncates free text but keeps the full URL', () => {
    const title = 'x'.repeat(400);
    const message = shared.formatTelegramMessage('issue', {
      number: 1,
      title,
      url: 'https://github.com/org/repo/issues/1',
      remaining: 0,
    });
    expect(message).not.toContain(title);
    expect(message).toContain('x'.repeat(197));
    expect(message).toContain('https://github.com/org/repo/issues/1');

    const reason = 'y'.repeat(900);
    const error = shared.formatTelegramMessage('error', { reason });
    expect(error).not.toContain(reason);
    expect(error).toContain('y'.repeat(497));
  });

  it('clamps a message to the safe Telegram length', () => {
    const long = 'z'.repeat(4000);
    const clamped = shared.clampTelegramMessage(long);
    expect(clamped.length).toBe(3900);
    expect(clamped.endsWith('...')).toBe(true);
  });
});

describe('telegram event selection', () => {
  it('uses all events when telegramEvents is not set', () => {
    expect(shared.telegramEventsFor({ telegramEnabled: true })).toEqual(
      shared.TELEGRAM_EVENT_NAMES,
    );
    for (const event of shared.TELEGRAM_EVENT_NAMES) {
      expect(shared.isTelegramEventEnabled({ telegramEnabled: true }, event)).toBe(true);
    }
  });

  it('sends nothing when telegramEnabled is false', async () => {
    const { notifier, calls, logs } = setup({ config: { telegramEnabled: false } });
    await expect(notifier.notify('start', fixtures.start)).resolves.toBe(false);
    await expect(notifier.notify('done', fixtures.done)).resolves.toBe(false);
    expect(calls).toHaveLength(0);
    expect(logs).toEqual([]);
  });

  it('sends nothing when telegramEvents is empty', async () => {
    const { notifier, calls } = setup({
      config: { telegramEnabled: true, telegramEvents: [] },
    });
    for (const event of shared.TELEGRAM_EVENT_NAMES) {
      await expect(notifier.notify(event, fixtures[event])).resolves.toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it('sends only events listed in telegramEvents', async () => {
    const { notifier, calls } = setup({
      config: { telegramEnabled: true, telegramEvents: ['done'] },
    });
    await expect(notifier.notify('start', fixtures.start)).resolves.toBe(false);
    await expect(notifier.notify('done', fixtures.done)).resolves.toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('telegram delivery', () => {
  it('disables sending without env and warns exactly once', async () => {
    const { notifier, calls, logs } = setup({
      envValue: {} as unknown as NodeJS.ProcessEnv,
    });
    await expect(notifier.notify('start', fixtures.start)).resolves.toBe(false);
    await expect(notifier.notify('done', fixtures.done)).resolves.toBe(false);
    expect(calls).toHaveLength(0);
    expect(logs.filter((line) => line.includes('TELEGRAM_BOT_TOKEN'))).toHaveLength(1);
  });

  it('sends one request per event with plain text and no parse mode', async () => {
    const { notifier, calls } = setup();
    await expect(notifier.notify('start', fixtures.start)).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    expect(body.chat_id).toBe('-100500');
    expect(body.text).toBe(shared.formatTelegramMessage('start', fixtures.start));
    expect(body.parse_mode).toBeUndefined();
  });

  it.each([
    [
      'timeout',
      { rejectWith: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) },
      'таймаут',
    ],
    ['401', { status: 401 }, 'HTTP 401'],
    ['429', { status: 429 }, 'HTTP 429'],
    ['unreachable', { rejectWith: new Error('fetch failed') }, 'сеть'],
  ])(
    'logs %s without leaking the token or URL and keeps working',
    async (_name, result, expected) => {
      const { notifier, logs, state, calls } = setup({ fetchResult: result });
      await expect(notifier.notify('done', fixtures.done)).resolves.toBe(false);
      expect(calls).toHaveLength(1);
      const log = logs.join('\n');
      expect(log).toContain(expected);
      expect(log).not.toContain('test-token-value');
      expect(log).not.toContain('api.telegram.org');
      expect(state.telegramSent).toEqual([]);
    },
  );
});

describe('telegram deduplication', () => {
  it('sends start at most once per process', async () => {
    const processState = { startSent: false, warnedMissingEnv: false };
    const first = setup({ processState });
    const second = setup({ processState });
    await expect(first.notifier.notify('start', fixtures.start)).resolves.toBe(true);
    await expect(second.notifier.notify('start', fixtures.start)).resolves.toBe(false);
    expect(first.calls.length + second.calls.length).toBe(1);
  });

  it('suppresses repeated issue, phase and pr events across restarts', async () => {
    const state: shared.TelegramState = { telegramSent: [] };
    const first = setup({ state });
    await expect(first.notifier.notify('issue', fixtures.issue)).resolves.toBe(true);
    await expect(first.notifier.notify('phase', fixtures.phase)).resolves.toBe(true);
    await expect(first.notifier.notify('pr', fixtures.pr)).resolves.toBe(true);
    expect(first.calls).toHaveLength(3);

    const restarted = setup({ state });
    await expect(restarted.notifier.notify('issue', fixtures.issue)).resolves.toBe(false);
    await expect(restarted.notifier.notify('phase', fixtures.phase)).resolves.toBe(false);
    await expect(restarted.notifier.notify('pr', fixtures.pr)).resolves.toBe(false);
    expect(restarted.calls).toHaveLength(0);
  });

  it('allows a new phase and a new issue in that phase', async () => {
    const { notifier, calls } = setup();
    await notifier.notify('phase', { phase: 1, milestone: 'MVP' });
    await notifier.notify('phase', { phase: 2, milestone: 'Webhooks' });
    await notifier.notify('issue', { phase: 1, number: 1, title: 'a', remaining: 0 });
    await notifier.notify('issue', { phase: 2, number: 2, title: 'b', remaining: 0 });
    expect(calls).toHaveLength(4);
  });

  it('deduplicates review by review count and fix by attempt and sha', async () => {
    const { notifier, calls } = setup();
    await notifier.notify('review', fixtures.review);
    await notifier.notify('review', fixtures.review);
    expect(calls).toHaveLength(1);
    await notifier.notify('review', { ...fixtures.review, reviewCount: 2 });
    expect(calls).toHaveLength(2);

    await notifier.notify('fix', fixtures.fix);
    await notifier.notify('fix', fixtures.fix);
    expect(calls).toHaveLength(3);
    await notifier.notify('fix', { ...fixtures.fix, sha: 'def5678' });
    expect(calls).toHaveLength(4);
  });

  it('persists terminal keys and clears them when the state is reset', async () => {
    const state: shared.TelegramState = { telegramSent: [] };
    const first = setup({ state });
    await expect(first.notifier.notify('done', fixtures.done)).resolves.toBe(true);
    expect(state.telegramSent).toContain('done:2');

    const restarted = setup({ state });
    await expect(restarted.notifier.notify('done', fixtures.done)).resolves.toBe(false);
    expect(restarted.calls).toHaveLength(0);

    state.telegramSent = [];
    const reset = setup({ state });
    await expect(reset.notifier.notify('done', fixtures.done)).resolves.toBe(true);
    expect(reset.calls).toHaveLength(1);
  });

  it('sends nothing from a child kilo run', async () => {
    const { notifier, calls, logs } = setup({
      envValue: { ...env, KILO_RALPH_CHILD: '1' } as unknown as NodeJS.ProcessEnv,
    });
    for (const event of shared.TELEGRAM_EVENT_NAMES) {
      await expect(notifier.notify(event, fixtures[event])).resolves.toBe(false);
    }
    expect(calls).toHaveLength(0);
    expect(logs).toEqual([]);
  });
});

describe.skipIf(!pluginAvailable)('plugin notifier parity', () => {
  it('formats and sends the same start message as the script', async () => {
    const state = { telegramSent: [] };
    const fetchMock = makeFetch();
    const notifier = pluginTelegram!.createTelegramNotifier({
      getConfig: () => ({ telegramEnabled: true }),
      state,
      log: () => undefined,
      env,
      fetchImpl: fetchMock.fn,
    });
    await expect(notifier.notify('start', fixtures.start)).resolves.toBe(true);
    const body = JSON.parse(String(fetchMock.calls[0].init.body)) as Record<string, unknown>;
    expect(body.text).toBe(shared.formatTelegramMessage('start', fixtures.start));
  });

  it('suppresses a persisted terminal event after restart', async () => {
    const state = { telegramSent: ['done:2'] };
    const fetchMock = makeFetch();
    const notifier = pluginTelegram!.createTelegramNotifier({
      getConfig: () => ({ telegramEnabled: true }),
      state,
      log: () => undefined,
      env,
      fetchImpl: fetchMock.fn,
    });
    await expect(notifier.notify('done', fixtures.done)).resolves.toBe(false);
    expect(fetchMock.calls).toHaveLength(0);
  });
});
