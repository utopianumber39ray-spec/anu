import { mkdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { AgentRuntime, OutboxRecord, SponsorProvider, TelegramApi } from './contracts.js';
import { Store } from './store.js';

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TELEGRAM_TEXT = 4000;
const MAX_OUTBOX_ATTEMPTS = 8;

export function chunkTelegramText(value: string): string[] {
  const text = value.trim();
  if (!text) return [];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > MAX_TELEGRAM_TEXT) {
    let cut = rest.lastIndexOf('\n', MAX_TELEGRAM_TEXT);
    if (cut < MAX_TELEGRAM_TEXT / 2) cut = rest.lastIndexOf(' ', MAX_TELEGRAM_TEXT);
    if (cut < MAX_TELEGRAM_TEXT / 2) cut = MAX_TELEGRAM_TEXT;
    if (cut > 0 && /[\uD800-\uDBFF]/.test(rest[cut - 1] ?? '')) cut -= 1;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function safeFileName(value: string | null, fallback: string): string {
  const name = basename(value ?? '').replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+/, '').slice(0, 100);
  return name || fallback;
}

function retryAfterMs(error: unknown, attempts: number): number {
  if (error && typeof error === 'object' && 'retryAfter' in error) {
    const seconds = Number(error.retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  return Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
}

export interface WorkerOptions {
  store: Store;
  runtime: AgentRuntime;
  telegram: TelegramApi;
  sponsor: SponsorProvider;
  workspaceRoot: string;
  pollIntervalMs?: number;
}

/** Serial model worker and durable Telegram outbox dispatcher. */
export class AnuWorker {
  private readonly store: Store;
  private readonly runtime: AgentRuntime;
  private readonly telegram: TelegramApi;
  private readonly sponsor: SponsorProvider;
  private readonly workspaceRoot: string;
  private readonly pollIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<void> | null = null;

  constructor(options: WorkerOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.telegram = options.telegram;
    this.sponsor = options.sponsor;
    this.workspaceRoot = resolve(options.workspaceRoot);
    this.pollIntervalMs = options.pollIntervalMs ?? 100;
  }

  start(): void {
    if (this.timer) return;
    this.store.recoverInterruptedUpdates();
    for (const run of this.store.recoverInterruptedRuns()) {
      this.store.enqueueOutbox({
        userId: run.userId, externalChatId: run.externalChatId, dedupeKey: `error:${run.id}`,
        method: 'sendMessage', payload: { chat_id: run.externalChatId, text: 'توقفت المهمة بسبب إعادة تشغيل الخادم. أرسل طلبك من جديد.' },
      });
    }
    this.timer = setInterval(() => this.kick(), this.pollIntervalMs);
    this.timer.unref();
    this.kick();
  }

  kick(): void {
    if (this.active) return;
    this.active = this.tick().finally(() => { this.active = null; });
    this.active.catch(() => undefined);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.active;
  }

  async tick(): Promise<void> {
    await this.processNextRun();
    await this.flushOutbox();
  }

  async processNextRun(): Promise<boolean> {
    const run = this.store.claimNextRun();
    if (!run) return false;
    try {
      const workspace = resolve(this.workspaceRoot, run.userId, run.id);
      if (!workspace.startsWith(`${this.workspaceRoot}/`)) throw new Error('INVALID_WORKSPACE');
      mkdirSync(workspace, { recursive: true });
      const attachments = this.store.attachments(run.inboundMessageId, run.userId);
      for (const attachment of attachments) {
        if (attachment.sizeBytes !== null && attachment.sizeBytes > MAX_ATTACHMENT_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
        const incoming = resolve(workspace, 'incoming');
        mkdirSync(incoming, { recursive: true });
        const fileName = safeFileName(attachment.fileName, `${attachment.kind}-${attachment.id}.bin`);
        const destination = resolve(incoming, fileName);
        if (!destination.startsWith(`${incoming}/`)) throw new Error('INVALID_ATTACHMENT_PATH');
        await this.telegram.download(attachment.fileId, destination);
        this.store.setAttachmentPath(attachment.id, run.userId, destination);
      }
      const result = await this.runtime.run({
        runId: run.id, userId: run.userId, conversationId: run.conversationId,
        text: run.inputText,
        history: this.store.history(run.userId, run.conversationId, run.inboundMessageId),
        attachments: this.store.attachments(run.inboundMessageId, run.userId), workspace,
      });
      if (!result.text.trim()) throw new Error('EMPTY_AGENT_RESULT');
      const deliveries: Parameters<Store['enqueueOutbox']>[0][] = [];
      const chunks = chunkTelegramText(result.text);
      chunks.forEach((text, index) => deliveries.push({
        userId: run.userId, externalChatId: run.externalChatId, dedupeKey: `answer:${run.id}:${index}`,
        method: 'sendMessage', payload: { chat_id: run.externalChatId, text },
      }));
      for (const artifact of result.artifacts.slice(0, 8)) {
        const artifactPath = resolve(artifact.path);
        if (!artifactPath.startsWith(`${workspace}/`)) throw new Error('ARTIFACT_OUTSIDE_WORKSPACE');
        deliveries.push({
          userId: run.userId, externalChatId: run.externalChatId,
          dedupeKey: `artifact:${run.id}:${artifact.name}`, method: 'sendDocument',
          payload: { chat_id: run.externalChatId, document: artifactPath },
        });
      }
      const user = this.store.user(run.userId);
      let sponsored = null;
      if (user?.adsOptIn) {
        try {
          sponsored = await this.sponsor.next(run.userId);
        } catch {
          // Sponsored content is optional and must never invalidate a real answer.
          sponsored = null;
        }
      }
      if (sponsored) {
        const text = `📢 إعلان\n${sponsored.text}${sponsored.url ? `\n${sponsored.url}` : ''}`;
        deliveries.push({
          userId: run.userId, externalChatId: run.externalChatId, dedupeKey: `ad:${run.id}`,
          method: 'sendMessage', payload: {
            chat_id: run.externalChatId, text: text.slice(0, MAX_TELEGRAM_TEXT),
            link_preview_options: { is_disabled: true },
          },
        });
      }
      this.store.completeRun(run.id, result.text, deliveries);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.transaction(() => {
        this.store.failRun(run.id, message);
        this.store.enqueueOutbox({
          userId: run.userId, externalChatId: run.externalChatId, dedupeKey: `error:${run.id}`,
          method: 'sendMessage', payload: {
            chat_id: run.externalChatId,
            text: message === 'ATTACHMENT_TOO_LARGE'
              ? 'المرفق أكبر من 10 MiB. أرسل ملفاً أصغر.'
              : 'تعذر إكمال الطلب الآن. لم يُنتج ANU إجابة؛ حاول مرة أخرى بعد قليل.',
          },
        });
      });
    }
    return true;
  }

  async flushOutbox(): Promise<number> {
    let sent = 0;
    for (const item of this.store.dueOutbox()) {
      try {
        await this.telegram.call(item.method, item.payload);
        this.store.markOutboxSent(item.id);
        sent += 1;
      } catch (error) {
        this.markFailure(item, error);
      }
    }
    return sent;
  }

  private markFailure(item: OutboxRecord, error: unknown): void {
    const attempts = item.attempts + 1;
    const retryAt = attempts >= MAX_OUTBOX_ATTEMPTS ? null : new Date(Date.now() + retryAfterMs(error, attempts));
    this.store.markOutboxFailure(item.id, error instanceof Error ? error.message : String(error), retryAt);
  }
}
