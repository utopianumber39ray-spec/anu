import type { TelegramApi } from '../contracts.js';
import { WebhookActiveError } from './errors.js';
import { asArray, incrementInt64, int64String, isRecord } from './json.js';

export interface TelegramPollerOptions {
  api: Pick<TelegramApi, 'call'>;
  onUpdate: (update: unknown) => Promise<{ duplicate: boolean }>;
  /** Telegram long-poll timeout in seconds. Kept short for a clean stop. */
  timeoutSeconds?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  allowedUpdates?: string[];
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function retryAfterOf(error: unknown): number | null {
  if (isRecord(error) && 'retryAfter' in error) {
    const value = error['retryAfter'];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value * 1000;
  }
  return null;
}

/** Development-only long polling. Refuses to run while a webhook is active. */
export class TelegramPoller {
  private readonly api: Pick<TelegramApi, 'call'>;
  private readonly onUpdate: (update: unknown) => Promise<{ duplicate: boolean }>;
  private readonly timeoutSeconds: number;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly allowedUpdates: string[];
  private controller: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private offset: string = '0';

  constructor(options: TelegramPollerOptions) {
    this.api = options.api;
    this.onUpdate = options.onUpdate;
    this.timeoutSeconds = options.timeoutSeconds ?? 5;
    this.minBackoffMs = options.minBackoffMs ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.allowedUpdates = options.allowedUpdates ?? ['message'];
    if (typeof options.api?.call !== 'function' || typeof options.onUpdate !== 'function') {
      throw new TypeError('TelegramPoller requires api.call and onUpdate');
    }
    if (!Number.isFinite(this.timeoutSeconds) || this.timeoutSeconds <= 0) {
      throw new TypeError('timeoutSeconds must be positive');
    }
  }

  get isRunning(): boolean {
    return this.controller !== null;
  }

  /** Check webhook state first, then start the background loop. */
  async start(): Promise<void> {
    if (this.controller !== null) throw new Error('telegram poller is already running');
    const controller = new AbortController();
    const info = await this.api.call<unknown>('getWebhookInfo', {}, controller.signal);
    const record = isRecord(info) ? info : null;
    const url = record === null ? null : record['url'];
    if (typeof url === 'string' && url.length > 0) {
      throw new WebhookActiveError();
    }
    this.controller = controller;
    this.loopPromise = this.loop(controller.signal);
    // The loop is observed by stop(); avoid an unhandled rejection warning.
    this.loopPromise.catch(() => undefined);
  }

  /** One getUpdates cycle. Public so it can be driven directly in tests. */
  async pollOnce(signal?: AbortSignal): Promise<number> {
    const numericOffset = Number(this.offset);
    if (!Number.isSafeInteger(numericOffset)) throw new RangeError('polling offset exceeded safe integer range');
    const updates = await this.api.call<unknown>(
      'getUpdates',
      {
        offset: numericOffset,
        timeout: this.timeoutSeconds,
        allowed_updates: [...this.allowedUpdates],
      },
      signal,
    );
    let handled = 0;
    for (const update of asArray(updates)) {
      const id = int64String(isRecord(update) ? update['update_id'] : null);
      if (id !== null) this.offset = incrementInt64(id);
      await this.onUpdate(update);
      handled++;
    }
    return handled;
  }

  /** Abort in-flight work and wait for the loop to unwind. */
  async stop(): Promise<void> {
    const controller = this.controller;
    const loop = this.loopPromise;
    this.controller = null;
    this.loopPromise = null;
    controller?.abort();
    if (loop !== null) await loop;
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let backoff = this.minBackoffMs;
    while (!signal.aborted) {
      try {
        await this.pollOnce(signal);
        backoff = this.minBackoffMs;
      } catch (error) {
        if (signal.aborted) break;
        const delay = retryAfterOf(error) ?? backoff;
        backoff = Math.min(this.maxBackoffMs, backoff * 2);
        await sleep(delay, signal);
      }
    }
  }
}
