import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentRunRecord,
  ConversationRecord,
  HistoryMessage,
  IncomingAttachment,
  MessageRecord,
  NormalizedIncomingMessage,
  OutboxRecord,
  StoredAttachment,
  UserRecord,
} from './contracts.js';

const SCHEMA_VERSION = 1;
const SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'ar' CHECK(language = 'ar'),
  ads_opt_in INTEGER NOT NULL DEFAULT 0 CHECK(ads_opt_in IN (0, 1)),
  created_at TEXT NOT NULL
);
CREATE TABLE channel_identities (
  channel TEXT NOT NULL,
  external_user_id TEXT NOT NULL,
  external_chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY(channel, external_user_id),
  UNIQUE(channel, external_chat_id)
);
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX conversations_active_idx ON conversations(user_id, archived, updated_at DESC);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX messages_conversation_idx ON messages(conversation_id, created_at, id);
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('photo', 'document')),
  file_id TEXT NOT NULL,
  file_unique_id TEXT NOT NULL,
  file_name TEXT,
  mime_type TEXT,
  size_bytes INTEGER,
  local_path TEXT,
  UNIQUE(message_id, file_unique_id)
);
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  inbound_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  external_chat_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed')),
  input_text TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX agent_runs_queue_idx ON agent_runs(status, created_at);
CREATE TABLE channel_updates (
  channel TEXT NOT NULL,
  update_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('received', 'processing', 'processed', 'failed')),
  error TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  PRIMARY KEY(channel, update_id)
);
CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  external_chat_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK(method IN ('sendMessage', 'sendDocument')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX outbox_pending_idx ON outbox(status, next_attempt_at, created_at);
CREATE INDEX outbox_run_order_idx ON outbox(run_id);
`;

type Row = Record<string, unknown>;
type SqlValue = string | number | null;
const text = (value: unknown) => String(value ?? '');
const optionalText = (value: unknown) => value === null || value === undefined ? null : String(value);
const bool = (value: unknown) => Number(value) === 1;
const stamp = () => new Date().toISOString();
const makeId = (prefix: string) => `${prefix}_${randomUUID()}`;

function userFrom(row: Row): UserRecord {
  return {
    id: text(row.id), displayName: text(row.display_name), language: 'ar',
    adsOptIn: bool(row.ads_opt_in), createdAt: text(row.created_at),
  };
}

function conversationFrom(row: Row): ConversationRecord {
  return {
    id: text(row.id), userId: text(row.user_id), title: text(row.title),
    archived: bool(row.archived), createdAt: text(row.created_at), updatedAt: text(row.updated_at),
  };
}

function messageFrom(row: Row): MessageRecord {
  return {
    id: text(row.id), userId: text(row.user_id), conversationId: text(row.conversation_id),
    role: text(row.role) === 'assistant' ? 'assistant' : 'user', content: text(row.content), createdAt: text(row.created_at),
  };
}

function runFrom(row: Row): AgentRunRecord {
  return {
    id: text(row.id), userId: text(row.user_id), conversationId: text(row.conversation_id),
    inboundMessageId: text(row.inbound_message_id), externalChatId: text(row.external_chat_id),
    status: text(row.status) as AgentRunRecord['status'], inputText: text(row.input_text),
    error: optionalText(row.error), createdAt: text(row.created_at), updatedAt: text(row.updated_at),
  };
}

function outboxFrom(row: Row): OutboxRecord {
  return {
    id: text(row.id), userId: text(row.user_id), externalChatId: text(row.external_chat_id),
    dedupeKey: text(row.dedupe_key), runId: optionalText(row.run_id),
    method: text(row.method) === 'sendDocument' ? 'sendDocument' : 'sendMessage',
    payload: JSON.parse(text(row.payload_json)) as Record<string, unknown>,
    status: text(row.status) as OutboxRecord['status'], attempts: Number(row.attempts),
    nextAttemptAt: text(row.next_attempt_at), lastError: optionalText(row.last_error),
    createdAt: text(row.created_at), sentAt: optionalText(row.sent_at),
  };
}

/** Durable ownership, update dedupe, agent queue, and outbound delivery state. */
export class Store {
  readonly db: DatabaseSync;
  private transactionDepth = 0;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL
    )`);
    const current = this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as Row;
    const version = Number(current.version ?? 0);
    if (version > SCHEMA_VERSION) throw new Error('DB_SCHEMA_NEWER_THAN_APP');
    if (version < SCHEMA_VERSION) {
      this.transaction(() => {
        this.db.exec(SCHEMA);
        this.db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(SCHEMA_VERSION, stamp());
      });
    }
  }

  close(): void { this.db.close(); }

  transaction<T>(operation: () => T): T {
    if (this.transactionDepth > 0) return operation();
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionDepth = 1;
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  private one<T extends Row = Row>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  private all<T extends Row = Row>(sql: string, ...params: SqlValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  /** Claims an update once; a failed previous attempt may be claimed again. */
  receiveUpdate(channel: 'telegram', updateId: string, payloadJson: string): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO channel_updates(
      channel, update_id, payload_json, status, received_at
    ) VALUES (?, ?, ?, 'processing', ?)`).run(channel, updateId, payloadJson, stamp());
    if (Number(result.changes) === 1) return true;
    const retry = this.db.prepare(`UPDATE channel_updates SET status='processing', processed_at=NULL, error=NULL
      WHERE channel=? AND update_id=? AND status='received'`).run(channel, updateId);
    return Number(retry.changes) === 1;
  }

  releaseUpdate(channel: 'telegram', updateId: string): void {
    this.db.prepare("UPDATE channel_updates SET status='received' WHERE channel=? AND update_id=? AND status='processing'")
      .run(channel, updateId);
  }

  markUpdateProcessed(channel: 'telegram', updateId: string, error?: string): void {
    this.db.prepare(`UPDATE channel_updates SET status=?, error=?, processed_at=?
      WHERE channel=? AND update_id=?`).run(error ? 'failed' : 'processed', error?.slice(0, 500) ?? null,
      stamp(), channel, updateId);
  }

  resolveUser(message: NormalizedIncomingMessage): { user: UserRecord; conversation: ConversationRecord; created: boolean } {
    return this.transaction(() => {
      const identity = this.one(`SELECT u.* FROM channel_identities i JOIN users u ON u.id=i.user_id
        WHERE i.channel=? AND i.external_user_id=?`, message.channel, message.externalUserId);
      let user = identity ? userFrom(identity) : undefined;
      let created = false;
      if (!user) {
        const existingChat = this.one('SELECT user_id FROM channel_identities WHERE channel=? AND external_chat_id=?',
          message.channel, message.externalChatId);
        if (existingChat) throw new Error('TELEGRAM_CHAT_IDENTITY_CONFLICT');
        const timestamp = stamp();
        const userId = makeId('usr');
        this.db.prepare('INSERT INTO users(id, display_name, created_at) VALUES (?, ?, ?)')
          .run(userId, message.displayName.slice(0, 120) || 'مستخدم ANU', timestamp);
        this.db.prepare(`INSERT INTO channel_identities(channel, external_user_id, external_chat_id, user_id, last_seen_at)
          VALUES (?, ?, ?, ?, ?)`).run(message.channel, message.externalUserId, message.externalChatId, userId, timestamp);
        user = userFrom(this.one('SELECT * FROM users WHERE id=?', userId)!);
        created = true;
      } else {
        this.db.prepare(`UPDATE channel_identities SET external_chat_id=?, last_seen_at=?
          WHERE channel=? AND external_user_id=?`).run(message.externalChatId, stamp(), message.channel, message.externalUserId);
      }
      return { user, conversation: this.activeConversation(user.id), created };
    });
  }

  user(userId: string): UserRecord | null {
    const row = this.one('SELECT * FROM users WHERE id=?', userId);
    return row ? userFrom(row) : null;
  }

  setAdsOptIn(userId: string, enabled: boolean): UserRecord {
    this.db.prepare('UPDATE users SET ads_opt_in=? WHERE id=?').run(enabled ? 1 : 0, userId);
    return this.user(userId)!;
  }

  activeConversation(userId: string): ConversationRecord {
    const existing = this.one('SELECT * FROM conversations WHERE user_id=? AND archived=0 ORDER BY updated_at DESC LIMIT 1', userId);
    if (existing) return conversationFrom(existing);
    return this.insertConversation(userId);
  }

  private insertConversation(userId: string): ConversationRecord {
    const timestamp = stamp();
    const id = makeId('cnv');
    this.db.prepare(`INSERT INTO conversations(id, user_id, title, archived, created_at, updated_at)
      VALUES (?, ?, 'محادثة شخصية', 0, ?, ?)`).run(id, userId, timestamp, timestamp);
    return conversationFrom(this.one('SELECT * FROM conversations WHERE id=?', id)!);
  }

  newConversation(userId: string): ConversationRecord {
    return this.transaction(() => {
      const timestamp = stamp();
      this.db.prepare('UPDATE conversations SET archived=1, updated_at=? WHERE user_id=? AND archived=0').run(timestamp, userId);
      return this.insertConversation(userId);
    });
  }

  /** Atomically persist the user's message, attachments, and exactly one queued run. */
  createInboundRun(message: NormalizedIncomingMessage, userId: string, conversationId: string): { messageId: string; runId: string } {
    return this.transaction(() => {
      const owned = this.one('SELECT id FROM conversations WHERE id=? AND user_id=? AND archived=0', conversationId, userId);
      if (!owned) throw new Error('CONVERSATION_NOT_OWNED');
      const timestamp = stamp();
      const messageId = makeId('msg');
      const runId = makeId('run');
      this.db.prepare(`INSERT INTO messages(id, user_id, conversation_id, role, content, created_at)
        VALUES (?, ?, ?, 'user', ?, ?)`).run(messageId, userId, conversationId, message.text, timestamp);
      const insertAttachment = this.db.prepare(`INSERT INTO attachments(
        id, message_id, user_id, kind, file_id, file_unique_id, file_name, mime_type, size_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const attachment of message.attachments) {
        insertAttachment.run(makeId('att'), messageId, userId, attachment.kind, attachment.fileId,
          attachment.fileUniqueId, attachment.fileName, attachment.mimeType, attachment.sizeBytes);
      }
      this.db.prepare(`INSERT INTO agent_runs(
        id, user_id, conversation_id, inbound_message_id, external_chat_id, status, input_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(runId, userId, conversationId, messageId,
        message.externalChatId, message.text, timestamp, timestamp);
      this.db.prepare('UPDATE conversations SET updated_at=? WHERE id=?').run(timestamp, conversationId);
      return { messageId, runId };
    });
  }

  claimNextRun(): AgentRunRecord | null {
    return this.transaction(() => {
      const row = this.one("SELECT * FROM agent_runs WHERE status='queued' ORDER BY created_at, id LIMIT 1");
      if (!row) return null;
      const claimed = this.db.prepare("UPDATE agent_runs SET status='running', updated_at=? WHERE id=? AND status='queued'")
        .run(stamp(), text(row.id));
      if (Number(claimed.changes) !== 1) return null;
      return runFrom(this.one('SELECT * FROM agent_runs WHERE id=?', text(row.id))!);
    });
  }

  run(runId: string): AgentRunRecord | null {
    const row = this.one('SELECT * FROM agent_runs WHERE id=?', runId);
    return row ? runFrom(row) : null;
  }

  history(userId: string, conversationId: string, excludeMessageId: string, limit = 20): HistoryMessage[] {
    const bounded = Math.max(1, Math.min(50, Math.trunc(limit)));
    const rows = this.all(`SELECT role, content FROM (
      SELECT rowid AS sequence, role, content FROM messages
      WHERE user_id=? AND conversation_id=? AND id<>?
      ORDER BY rowid DESC LIMIT ?
    ) ORDER BY sequence`, userId, conversationId, excludeMessageId, bounded);
    return rows.map(row => ({ role: text(row.role) === 'assistant' ? 'assistant' : 'user', content: text(row.content) }));
  }

  attachments(messageId: string, userId: string): StoredAttachment[] {
    return this.all('SELECT * FROM attachments WHERE message_id=? AND user_id=? ORDER BY id', messageId, userId).map(row => ({
      id: text(row.id), messageId, userId, kind: text(row.kind) === 'document' ? 'document' : 'photo',
      fileId: text(row.file_id), fileUniqueId: text(row.file_unique_id), fileName: optionalText(row.file_name),
      mimeType: optionalText(row.mime_type), sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
      localPath: optionalText(row.local_path),
    }));
  }

  setAttachmentPath(attachmentId: string, userId: string, localPath: string): void {
    this.db.prepare('UPDATE attachments SET local_path=? WHERE id=? AND user_id=?').run(localPath, attachmentId, userId);
  }

  completeRun(runId: string, result: string, deliveries: Parameters<Store['enqueueOutbox']>[0][] = []): MessageRecord {
    return this.transaction(() => {
      const run = this.run(runId);
      if (!run || run.status !== 'running') throw new Error('RUN_NOT_RUNNING');
      const timestamp = stamp();
      const messageId = makeId('msg');
      this.db.prepare("UPDATE agent_runs SET status='completed', error=NULL, updated_at=? WHERE id=? AND status='running'")
        .run(timestamp, runId);
      this.db.prepare(`INSERT INTO messages(id, user_id, conversation_id, role, content, created_at)
        VALUES (?, ?, ?, 'assistant', ?, ?)`).run(messageId, run.userId, run.conversationId, result, timestamp);
      this.db.prepare('UPDATE conversations SET updated_at=? WHERE id=?').run(timestamp, run.conversationId);
      for (const delivery of deliveries) this.enqueueOutbox({ ...delivery, runId: delivery.runId ?? run.id });
      return messageFrom(this.one('SELECT * FROM messages WHERE id=?', messageId)!);
    });
  }

  failRun(runId: string, error: string): void {
    this.db.prepare("UPDATE agent_runs SET status='failed', error=?, updated_at=? WHERE id=? AND status='running'")
      .run(error.slice(0, 500), stamp(), runId);
  }

  /** A process crash may leave an update claimed before its transaction committed. */
  recoverInterruptedUpdates(): void {
    this.db.prepare("UPDATE channel_updates SET status='received' WHERE status='processing'").run();
  }

  /** A crashed model run is failed, never silently repeated at unknown cost. */
  recoverInterruptedRuns(): AgentRunRecord[] {
    return this.transaction(() => {
      const rows = this.all("SELECT * FROM agent_runs WHERE status='running'");
      this.db.prepare("UPDATE agent_runs SET status='failed', error='SERVER_RESTARTED', updated_at=? WHERE status='running'")
        .run(stamp());
      return rows.map(runFrom);
    });
  }

  enqueueOutbox(input: {
    userId: string; externalChatId: string; dedupeKey: string; runId?: string;
    method: OutboxRecord['method']; payload: Record<string, unknown>; delayMs?: number;
  }): OutboxRecord {
    const timestamp = stamp();
    const id = makeId('out');
    this.db.prepare(`INSERT OR IGNORE INTO outbox(
      id, user_id, external_chat_id, dedupe_key, run_id, method, payload_json, status, next_attempt_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(id, input.userId, input.externalChatId, input.dedupeKey,
      input.runId ?? null, input.method, JSON.stringify(input.payload), new Date(Date.now() + (input.delayMs ?? 0)).toISOString(), timestamp);
    return outboxFrom(this.one('SELECT * FROM outbox WHERE dedupe_key=?', input.dedupeKey)!);
  }

  dueOutbox(at = new Date(), limit = 10): OutboxRecord[] {
    const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
    return this.all(`SELECT o.* FROM outbox o
      WHERE o.status='pending' AND o.next_attempt_at<=?
        AND (o.run_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM outbox earlier
          WHERE earlier.run_id=o.run_id AND earlier.rowid<o.rowid AND earlier.status<>'sent'
        ))
      ORDER BY o.rowid LIMIT ?`, at.toISOString(), bounded).map(outboxFrom);
  }

  markOutboxSent(outboxId: string): void {
    this.db.prepare("UPDATE outbox SET status='sent', sent_at=?, last_error=NULL WHERE id=? AND status='pending'")
      .run(stamp(), outboxId);
  }

  markOutboxFailure(outboxId: string, error: string, retryAt: Date | null): void {
    this.transaction(() => {
      const current = this.one('SELECT rowid AS sequence, run_id FROM outbox WHERE id=?', outboxId);
      this.db.prepare(`UPDATE outbox SET status=?, attempts=attempts+1, next_attempt_at=?, last_error=? WHERE id=? AND status='pending'`)
        .run(retryAt ? 'pending' : 'failed', retryAt?.toISOString() ?? stamp(), error.slice(0, 500), outboxId);
      if (!retryAt && current?.run_id) {
        this.db.prepare(`UPDATE outbox SET status='failed', last_error='DEPENDENCY_FAILED'
          WHERE run_id=? AND rowid>? AND status='pending'`).run(text(current.run_id), Number(current.sequence));
      }
    });
  }

  counts(): { users: number; queuedRuns: number; pendingOutbox: number; updates: number } {
    const count = (sql: string) => Number((this.one(sql) as Row).count);
    return {
      users: count('SELECT COUNT(*) AS count FROM users'),
      queuedRuns: count("SELECT COUNT(*) AS count FROM agent_runs WHERE status='queued'"),
      pendingOutbox: count("SELECT COUNT(*) AS count FROM outbox WHERE status='pending'"),
      updates: count('SELECT COUNT(*) AS count FROM channel_updates'),
    };
  }
}
