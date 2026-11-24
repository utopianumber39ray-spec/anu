import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedIncomingMessage } from '../src/contracts.js';
import { Store } from '../src/store.js';

function incoming(overrides: Partial<NormalizedIncomingMessage> = {}): NormalizedIncomingMessage {
  return {
    channel: 'telegram', updateId: '1001', externalUserId: '9007199254740993',
    externalChatId: '9007199254740993', displayName: 'علي', text: 'مرحبا', attachments: [], ...overrides,
  };
}

test('schema is versioned and Telegram updates are idempotent', () => {
  const store = new Store(':memory:');
  assert.equal(store.receiveUpdate('telegram', '1001', '{"update_id":1001}'), true);
  assert.equal(store.receiveUpdate('telegram', '1001', '{"update_id":1001}'), false);
  store.releaseUpdate('telegram', '1001');
  assert.equal(store.receiveUpdate('telegram', '1001', '{"update_id":1001}'), true, 'a failed attempt is retryable');
  store.markUpdateProcessed('telegram', '1001');
  assert.equal(store.receiveUpdate('telegram', '1001', '{"update_id":1001}'), false);
  const migration = store.db.prepare('SELECT version FROM schema_migrations').get();
  assert.equal(Number(migration?.version), 1);
  assert.equal(store.counts().updates, 1);
  store.close();
});

test('one Telegram identity owns one personal conversation and large ids remain exact', () => {
  const store = new Store(':memory:');
  const first = store.resolveUser(incoming());
  const second = store.resolveUser(incoming({ updateId: '1002', text: 'ثانية' }));
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.user.id, second.user.id);
  assert.equal(first.conversation.id, second.conversation.id);
  assert.equal(store.counts().users, 1);
  const identity = store.db.prepare('SELECT external_user_id FROM channel_identities').get();
  assert.equal(identity?.external_user_id, '9007199254740993');
  const fresh = store.newConversation(first.user.id);
  assert.notEqual(fresh.id, first.conversation.id);
  assert.equal(store.activeConversation(first.user.id).id, fresh.id);
  store.close();
});

test('message, attachments and queued run commit atomically with scoped history', () => {
  const store = new Store(':memory:');
  const { user, conversation } = store.resolveUser(incoming());
  const created = store.createInboundRun(incoming({ attachments: [{
    kind: 'photo', fileId: 'file-id', fileUniqueId: 'unique-id', fileName: null,
    mimeType: 'image/jpeg', sizeBytes: 1200,
  }] }), user.id, conversation.id);
  const claimed = store.claimNextRun();
  assert.equal(claimed?.id, created.runId);
  assert.equal(store.claimNextRun(), null);
  assert.equal(store.attachments(created.messageId, user.id).length, 1);
  assert.equal(store.attachments(created.messageId, 'usr_other').length, 0);
  store.completeRun(created.runId, 'أهلاً علي');
  const next = store.createInboundRun(incoming({ updateId: '1002', text: 'كيف حالك؟' }), user.id, conversation.id);
  assert.deepEqual(store.history(user.id, conversation.id, next.messageId).map(message => message.content), ['مرحبا', 'أهلاً علي']);
  assert.equal(store.history('usr_other', conversation.id, next.messageId).length, 0);
  store.close();
});

test('interrupted runs fail honestly instead of being silently run twice', () => {
  const store = new Store(':memory:');
  const { user, conversation } = store.resolveUser(incoming());
  const created = store.createInboundRun(incoming(), user.id, conversation.id);
  assert.equal(store.claimNextRun()?.id, created.runId);
  const recovered = store.recoverInterruptedRuns();
  assert.equal(recovered.length, 1);
  assert.equal(store.run(created.runId)?.status, 'failed');
  assert.equal(store.run(created.runId)?.error, 'SERVER_RESTARTED');
  store.close();
});

test('outbox dedupe, retry scheduling and terminal state are durable', () => {
  const store = new Store(':memory:');
  const { user } = store.resolveUser(incoming());
  const input = {
    userId: user.id, externalChatId: '9007199254740993', dedupeKey: 'answer:run-1',
    method: 'sendMessage' as const, payload: { chat_id: '9007199254740993', text: 'رد' },
  };
  const first = store.enqueueOutbox(input);
  const duplicate = store.enqueueOutbox(input);
  assert.equal(first.id, duplicate.id);
  assert.equal(store.dueOutbox().length, 1);
  const retryAt = new Date(Date.now() + 30_000);
  store.markOutboxFailure(first.id, 'RATE_LIMIT', retryAt);
  assert.equal(store.dueOutbox().length, 0);
  assert.equal(store.dueOutbox(new Date(retryAt.getTime() + 1))[0]?.attempts, 1);
  store.markOutboxSent(first.id);
  assert.equal(store.dueOutbox(new Date(retryAt.getTime() + 1)).length, 0);
  assert.equal(store.counts().pendingOutbox, 0);
  store.close();
});

test('run outbox preserves insertion order and blocks dependents across retries and terminal failure', () => {
  const store = new Store(':memory:');
  const { user, conversation } = store.resolveUser(incoming());
  const created = store.createInboundRun(incoming(), user.id, conversation.id);
  store.claimNextRun();
  store.completeRun(created.runId, 'إجابة كاملة', [
    { userId: user.id, externalChatId: '9007199254740993', dedupeKey: 'answer:run:0', method: 'sendMessage', payload: { text: 'أول' } },
    { userId: user.id, externalChatId: '9007199254740993', dedupeKey: 'answer:run:1', method: 'sendMessage', payload: { text: 'ثانٍ' } },
    { userId: user.id, externalChatId: '9007199254740993', dedupeKey: 'ad:run', method: 'sendMessage', payload: { text: 'إعلان' } },
  ]);
  const first = store.dueOutbox();
  assert.deepEqual(first.map(item => item.dedupeKey), ['answer:run:0']);
  assert.equal(first[0]?.runId, created.runId);
  store.markOutboxSent(first[0]!.id);
  const second = store.dueOutbox();
  assert.deepEqual(second.map(item => item.dedupeKey), ['answer:run:1']);
  const retryAt = new Date(Date.now() + 30_000);
  store.markOutboxFailure(second[0]!.id, 'RATE_LIMIT', retryAt);
  assert.deepEqual(store.dueOutbox(new Date(retryAt.getTime() + 1)).map(item => item.dedupeKey), ['answer:run:1']);
  store.markOutboxFailure(second[0]!.id, 'TERMINAL', null);
  assert.equal(store.dueOutbox(new Date(retryAt.getTime() + 1)).length, 0);
  const ad = store.db.prepare("SELECT status, last_error FROM outbox WHERE dedupe_key='ad:run'").get();
  assert.equal(ad?.status, 'failed');
  assert.equal(ad?.last_error, 'DEPENDENCY_FAILED');
  assert.equal(store.counts().pendingOutbox, 0);
  store.close();
});
