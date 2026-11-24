import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import type { TelegramApi } from '../src/contracts.js';
import {
  DEFAULT_MAX_DOWNLOAD_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  TelegramApiError,
  TelegramClient,
  TelegramDownloadError,
  TelegramPoller,
  TelegramTransportError,
  TelegramUploadError,
  WebhookActiveError,
  normalizeTelegramUpdate,
  parseJsonLossless,
  readUpdateId,
  registerTelegramWebhook,
  safeEqual,
  TELEGRAM_WEBHOOK_PATH,
} from '../src/telegram/index.js';

const SECRET = 'a_very_long_and_random_urlsafe_secret_1234567890';
const TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnop';
const failures: string[] = [];

/** Run tests in order; the final test prints the gate marker only if none failed. */
function t(name: string, fn: () => Promise<void> | void): void {
  test(name, async () => {
    try {
      await fn();
    } catch (error) {
      failures.push(name);
      throw error;
    }
  });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

type FakeHandler = (url: string, init: RequestInit) => Promise<Response> | Response;

function makeClient(
  handler: FakeHandler,
  options: { maxDownloadBytes?: number; maxUploadBytes?: number; timeoutMs?: number } = {},
): {
  client: TelegramClient;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  };
  const client = new TelegramClient({
    token: TOKEN,
    baseUrl: 'https://api.test',
    fetch: fetchImpl,
    ...options,
  });
  return { client, calls };
}

function headerValue(init: RequestInit, name: string): string {
  const headers = init.headers;
  if (headers instanceof Headers) return headers.get(name) ?? '';
  if (Array.isArray(headers)) {
    return headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? '';
  }
  return headers?.[name] ?? '';
}

function post(app: FastifyInstance, payload: string, secret?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (secret !== undefined) headers['x-telegram-bot-api-secret-token'] = secret;
  return app.inject({ method: 'POST', url: TELEGRAM_WEBHOOK_PATH, payload, headers });
}

const privateText = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: 555, type: 'private', first_name: 'A' },
      from: { id: 555, is_bot: false, first_name: 'Ada', last_name: 'L' },
      text: 'مرحبا',
      ...extra,
    },
  });

t('webhook: secret is checked before parsing and missing/wrong secrets get 401', async () => {
  let updates = 0;
  const app = Fastify();
  registerTelegramWebhook(app, {
    secretToken: SECRET,
    onUpdate: async () => {
      updates++;
      return { duplicate: false };
    },
  });
  await app.ready();
  try {
    const missing = await post(app, '{not json');
    assert.equal(missing.statusCode, 401);
    const wrong = await post(app, '{not json', 'wrong_secret');
    assert.equal(wrong.statusCode, 401);
    // Even an oversized body must be rejected before the parser runs.
    const huge = await post(app, JSON.stringify({ blob: 'x'.repeat(70 * 1024) }), 'wrong_secret');
    assert.equal(huge.statusCode, 401);
    assert.equal(updates, 0);

    assert.equal(safeEqual(SECRET, SECRET), true);
    assert.equal(safeEqual(SECRET, `${SECRET}x`), false);
    assert.equal(safeEqual('a', 'ab'), false);

    const good = await post(app, privateText(), SECRET);
    assert.equal(good.statusCode, 200);
    assert.equal(updates, 1);
  } finally {
    await app.close();
  }
});

t('webhook: duplicate is acknowledged with 200 and no agent wait', async () => {
  const app = Fastify();
  registerTelegramWebhook(app, { secretToken: SECRET, onUpdate: async () => ({ duplicate: true }) });
  await app.ready();
  try {
    const response = await post(app, privateText(), SECRET);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, duplicate: true });
  } finally {
    await app.close();
  }
});

t('webhook: non-duplicate ack and storage failure mapping', async () => {
  const app = Fastify();
  let fail = false;
  registerTelegramWebhook(app, {
    secretToken: SECRET,
    onUpdate: async () => {
      if (fail) throw new Error('insert failed');
      return { duplicate: false };
    },
  });
  await app.ready();
  try {
    const ok = await post(app, privateText(), SECRET);
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { ok: true, duplicate: false });
    fail = true;
    const broken = await post(app, privateText({ message_id: 11 }), SECRET);
    assert.equal(broken.statusCode, 503);
  } finally {
    await app.close();
  }
});

t('webhook: malformed and non-object bodies get 400 before onUpdate', async () => {
  let updates = 0;
  const app = Fastify();
  registerTelegramWebhook(app, {
    secretToken: SECRET,
    onUpdate: async () => {
      updates++;
      return { duplicate: false };
    },
  });
  await app.ready();
  try {
    const malformed = await post(app, '{"update_id":', SECRET);
    assert.equal(malformed.statusCode, 400);
    const array = await post(app, '[]', SECRET);
    assert.equal(array.statusCode, 400);
    const empty = await post(app, '', SECRET);
    assert.equal(empty.statusCode, 400);
    assert.equal(updates, 0);
  } finally {
    await app.close();
  }
});

t('normalization: private text keeps int64 ids as exact strings', () => {
  const raw =
    '{"update_id":9007199254740993,"message":{"message_id":42,"date":1,"chat":{"id":9007199254740995,"type":"private"},"from":{"id":9007199254740997,"is_bot":false,"first_name":"Ada","last_name":"L"},"text":"مرحبا"}}';
  const result = normalizeTelegramUpdate(raw);
  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  assert.equal(result.message.channel, 'telegram');
  assert.equal(result.message.updateId, '9007199254740993');
  assert.equal(result.message.externalChatId, '9007199254740995');
  assert.equal(result.message.externalUserId, '9007199254740997');
  assert.equal(result.message.displayName, 'Ada L');
  assert.equal(result.message.text, 'مرحبا');
  assert.deepEqual(result.message.attachments, []);
  assert.equal(readUpdateId(parseJsonLossless(raw)), '9007199254740993');
});

t('normalization: caption and document become one attachment with metadata', () => {
  const update = {
    update_id: 2,
    message: {
      message_id: 3,
      chat: { id: 44, type: 'private' },
      from: { id: 44, is_bot: false, first_name: 'Z' },
      caption: 'تقرير',
      document: {
        file_id: 'doc-id',
        file_unique_id: 'doc-unique',
        file_name: 'report.pdf',
        mime_type: 'application/pdf',
        file_size: 1234,
      },
    },
  };
  const result = normalizeTelegramUpdate(update);
  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  assert.equal(result.message.text, 'تقرير');
  assert.deepEqual(result.message.attachments, [
    {
      kind: 'document',
      fileId: 'doc-id',
      fileUniqueId: 'doc-unique',
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1234,
    },
  ]);
});

t('normalization: largest photo wins by file size', () => {
  const update = {
    update_id: 3,
    message: {
      chat: { id: 9, type: 'private' },
      from: { id: 9, is_bot: false, username: 'solo' },
      photo: [
        { file_id: 'small', file_unique_id: 's', width: 90, height: 90, file_size: 100 },
        { file_id: 'large', file_unique_id: 'l', width: 800, height: 600, file_size: 90_000 },
        { file_id: 'medium', file_unique_id: 'm', width: 400, height: 300, file_size: 9_000 },
      ],
    },
  };
  const result = normalizeTelegramUpdate(update);
  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  assert.equal(result.message.displayName, 'solo');
  assert.equal(result.message.attachments.length, 1);
  assert.equal(result.message.attachments[0]?.kind, 'photo');
  assert.equal(result.message.attachments[0]?.fileId, 'large');
  assert.equal(result.message.attachments[0]?.sizeBytes, 90_000);
});

t('normalization: groups, channels, edited posts, service and call messages are rejected', () => {
  const base = {
    update_id: 4,
    message: {
      chat: { id: 1, type: 'private' },
      from: { id: 1, is_bot: false, first_name: 'A' },
      text: 'hi',
    },
  };
  const cases: Array<{ update: unknown; reason: string }> = [
    {
      update: { ...base, message: { ...base.message, chat: { id: -100, type: 'supergroup' } } },
      reason: 'non-private-chat',
    },
    {
      update: { ...base, message: { ...base.message, chat: { id: -100, type: 'channel' } } },
      reason: 'channel-chat',
    },
    { update: { update_id: 4, edited_message: base.message }, reason: 'ignored-update-type:edited_message' },
    { update: { update_id: 4, channel_post: base.message }, reason: 'ignored-update-type:channel_post' },
    { update: { ...base, message: { ...base.message, new_chat_members: [{ id: 1 }] } }, reason: 'service-message' },
    { update: { ...base, message: { ...base.message, voice_call: {} } }, reason: 'calls-not-supported' },
  ];
  for (const item of cases) {
    const result = normalizeTelegramUpdate(item.update);
    assert.equal(result.kind, 'ignored', JSON.stringify(item.update));
    if (result.kind !== 'ignored') continue;
    assert.equal(result.updateId, '4');
    assert.ok(result.reason.startsWith(item.reason), `${result.reason} should start with ${item.reason}`);
  }
});

t('normalization: voice and audio are honestly unsupported, not silently parsed', () => {
  for (const [key, reason] of [
    ['voice', 'voice-unsupported'],
    ['audio', 'audio-unsupported'],
  ] as const) {
    const result = normalizeTelegramUpdate({
      update_id: 5,
      message: {
        chat: { id: 77, type: 'private' },
        from: { id: 77, is_bot: false, first_name: 'A' },
        caption: 'message',
        [key]: { file_id: 'f', file_unique_id: 'u', duration: 3 },
      },
    });
    assert.equal(result.kind, 'unsupported');
    if (result.kind !== 'unsupported') continue;
    assert.equal(result.updateId, '5');
    assert.equal(result.externalChatId, '77');
    assert.equal(result.reason, reason);
  }
});

t('client: send methods pass through call and errors keep retry metadata', async () => {
  const { client, calls } = makeClient(() => jsonResponse({ ok: true, result: { message_id: 1 } }));
  const sent = await client.sendMessage(123, 'hello');
  assert.deepEqual(sent, { message_id: 1 });
  await client.sendDocument('123', 'file-id');
  assert.equal(calls[0]?.url, `https://api.test/bot${TOKEN}/sendMessage`);
  assert.equal(calls[0]?.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { chat_id: 123, text: 'hello' });
  assert.equal(calls[1]?.url, `https://api.test/bot${TOKEN}/sendDocument`);
  assert.ok(calls[0]?.init.signal instanceof AbortSignal);

  const failing = makeClient(() =>
    jsonResponse(
      { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3.5 } },
      429,
    ),
  );
  await assert.rejects(
    () => failing.client.call('sendMessage', { chat_id: 1, text: 'x' }),
    (error: unknown) => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.status, 429);
      assert.equal(error.errorCode, 429);
      assert.equal(error.retryAfter, 3.5);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
});

t('client: transport timeouts are reported without the token', async () => {
  const { client } = makeClient(async () => {
    throw new DOMException('timed out', 'TimeoutError');
  });
  await assert.rejects(
    () => client.call('getMe'),
    (error: unknown) => {
      assert.ok(error instanceof TelegramTransportError);
      assert.equal(error.reason, 'timeout');
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    },
  );
});

t('client: download enforces the byte limit, safe paths and atomic writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anu-telegram-'));
  try {
    // Declared size above the default 10 MiB is refused before fetching bytes.
    const declared = makeClient(() => jsonResponse({ ok: true, result: { file_path: 'a.txt', file_size: DEFAULT_MAX_DOWNLOAD_BYTES + 1 } }));
    await assert.rejects(
      () => declared.client.download('f1', join(dir, 'a.txt')),
      (error: unknown) => error instanceof TelegramDownloadError && error.reason === 'limit',
    );
    assert.equal(declared.calls.length, 1);

    // Unsafe getFile path is refused.
    const traversal = makeClient(() => jsonResponse({ ok: true, result: { file_path: '../../etc/passwd' } }));
    await assert.rejects(
      () => traversal.client.download('f2', join(dir, 'b.txt')),
      (error: unknown) => error instanceof TelegramDownloadError && error.reason === 'invalid-path',
    );

    // An unsafe destination is refused.
    const badDestination = makeClient(() => jsonResponse({ ok: true, result: { file_path: 'a.txt', file_size: 3 } }));
    await assert.rejects(
      () => badDestination.client.download('f3', `${dir}/../escape.txt`),
      (error: unknown) => error instanceof TelegramDownloadError && error.reason === 'invalid-destination',
    );

    // content-length above the limit is refused without writing a file.
    const oversized = makeClient((url) =>
      url.startsWith('https://api.test/file/')
        ? new Response('x', { status: 200, headers: { 'content-length': String(DEFAULT_MAX_DOWNLOAD_BYTES + 1) } })
        : jsonResponse({ ok: true, result: { file_path: 'a.txt', file_size: 1 } }),
    );
    await assert.rejects(
      () => oversized.client.download('f4', join(dir, 'oversized.txt')),
      (error: unknown) => error instanceof TelegramDownloadError && error.reason === 'limit',
    );

    // A streamed body without content-length is capped while writing.
    const streamed = makeClient(
      (url) => {
        if (!url.startsWith('https://api.test/file/')) {
          return jsonResponse({ ok: true, result: { file_path: 'a.txt', file_size: 5 } });
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('hello world'));
            controller.close();
          },
        });
        return new Response(body, { status: 200 });
      },
      { maxDownloadBytes: 5 },
    );
    await assert.rejects(
      () => streamed.client.download('f5', join(dir, 'streamed.txt')),
      (error: unknown) => error instanceof TelegramDownloadError && error.reason === 'limit',
    );

    // Successful bounded download writes exactly the expected bytes.
    const good = makeClient((url) =>
      url.startsWith('https://api.test/file/')
        ? new Response('hello', { status: 200 })
        : jsonResponse({ ok: true, result: { file_path: 'docs/a.txt', file_size: 5 } }),
    );
    const result = await good.client.download('f6', join(dir, 'nested', 'saved.txt'));
    assert.deepEqual(result, { sizeBytes: 5 });
    assert.equal(await readFile(join(dir, 'nested', 'saved.txt'), 'utf8'), 'hello');
    const leftovers = await readdir(dir);
    assert.ok(!leftovers.some((name) => name.includes('.tmp')), 'temporary files must be cleaned up');
    await writeFile(join(dir, 'existing.txt'), 'old');
    await good.client.download('f6', join(dir, 'existing.txt'));
    assert.equal(await readFile(join(dir, 'existing.txt'), 'utf8'), 'hello');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

t('polling: refuses to start while a webhook is active', async () => {
  const methods: string[] = [];
  const api: Pick<TelegramApi, 'call'> = {
    call: async <T>(method: string): Promise<T> => {
      methods.push(method);
      const value: unknown =
        method === 'getWebhookInfo' ? { url: 'https://example.com/hook', pending_update_count: 0 } : [];
      return value as T;
    },
  };
  const poller = new TelegramPoller({ api, onUpdate: async () => ({ duplicate: false }) });
  await assert.rejects(() => poller.start(), (error: unknown) => error instanceof WebhookActiveError);
  assert.deepEqual(methods, ['getWebhookInfo']);
  assert.equal(poller.isRunning, false);
});

t('polling: short getUpdates, message-only updates, offset and clean stop', async () => {
  const calls: Array<{ method: string; payload: Record<string, unknown> | undefined }> = [];
  const api: Pick<TelegramApi, 'call'> = {
    call: async <T>(method: string, payload?: Record<string, unknown>): Promise<T> => {
      calls.push({ method, payload });
      let value: unknown = null;
      if (method === 'getWebhookInfo') value = { url: '' };
      if (method === 'getUpdates') {
        value = [
          { update_id: 7, message: { chat: { id: 1, type: 'private' } } },
          { update_id: 8, message: { chat: { id: 1, type: 'private' } } },
        ];
      }
      return value as T;
    },
  };
  const seen: number[] = [];
  const poller = new TelegramPoller({
    api,
    onUpdate: async (update) => {
      const id = readUpdateId(update);
      if (id !== null) seen.push(Number(id));
      return { duplicate: false };
    },
    timeoutSeconds: 3,
  });
  await poller.start();
  assert.equal(poller.isRunning, true);
  await poller.stop();
  assert.equal(poller.isRunning, false);
  assert.deepEqual(seen, [7, 8]);
  const getUpdates = calls.find((call) => call.method === 'getUpdates');
  assert.ok(getUpdates !== undefined && getUpdates.payload !== undefined);
  assert.deepEqual(getUpdates.payload['allowed_updates'], ['message']);
  assert.equal(getUpdates.payload['timeout'], 3);
  assert.equal(getUpdates.payload['offset'], 0);

  await poller.pollOnce();
  const second = calls.filter((call) => call.method === 'getUpdates')[1];
  assert.equal(second?.payload?.['offset'], 9);
});

t('parser: __proto__ in raw JSON cannot pollute prototypes', () => {
  const raw =
    '{"update_id":9,"message":{"chat":{"id":1,"type":"private"},"from":{"id":1,"first_name":"A"},"text":"x","__proto__":{"polluted":true}}}';
  const parsed = parseJsonLossless(raw);
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  assert.equal(normalizeTelegramUpdate(raw).kind, 'message');
});

t('webhook: an onUpdate contract violation is a storage failure', async () => {
  const app = Fastify();
  registerTelegramWebhook(app, {
    secretToken: SECRET,
    onUpdate: async () => ({} as { duplicate: boolean }),
  });
  await app.ready();
  try {
    const response = await post(app, privateText(), SECRET);
    assert.equal(response.statusCode, 503);
  } finally {
    await app.close();
  }
});

t('client: Retry-After header is preserved when the body has no parameters', async () => {
  const bad = makeClient(() =>
    jsonResponse({ ok: false, error_code: 429, description: 'slow down' }, 429, { 'retry-after': '7' }),
  );
  await assert.rejects(
    () => bad.client.call('getMe'),
    (error: unknown) => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.retryAfter, 7);
      assert.equal(error.errorCode, 429);
      return true;
    },
  );
});

t('normalization: photo falls back to dimensions when file sizes are absent', () => {
  const result = normalizeTelegramUpdate({
    update_id: 6,
    message: {
      chat: { id: 3, type: 'private' },
      from: { id: 3, is_bot: false, first_name: 'A' },
      photo: [
        { file_id: 'tiny', file_unique_id: 't', width: 10, height: 10 },
        { file_id: 'big', file_unique_id: 'b', width: 100, height: 200 },
      ],
    },
  });
  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  assert.equal(result.message.attachments[0]?.fileId, 'big');
  assert.equal(result.message.attachments[0]?.sizeBytes, null);
});

t('client: refuses a symlink as download destination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anu-telegram-link-'));
  try {
    const outside = join(dir, 'outside.txt');
    await writeFile(outside, 'secret');
    const link = join(dir, 'link.txt');
    await symlink(outside, link);
    const { client } = makeClient(() => jsonResponse({ ok: true, result: { file_path: 'a.txt', file_size: 1 } }));
    await assert.rejects(
      () => client.download('f7', link),
      (error: unknown) => error instanceof TelegramDownloadError && error.reason === 'invalid-destination',
    );
    assert.equal(await readFile(outside, 'utf8'), 'secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

t('client: sendDocument absolute path is multipart and never leaks the path as JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anu-telegram-upload-'));
  try {
    const filePath = join(dir, 'report.pdf');
    await writeFile(filePath, 'file-bytes');
    const { client, calls } = makeClient(() => jsonResponse({ ok: true, result: { message_id: 9 } }));
    const result = await client.call('sendDocument', {
      chat_id: 123,
      document: filePath,
      caption: 'تقرير',
    });
    assert.deepEqual(result, { message_id: 9 });

    const init = calls[0]?.init;
    assert.ok(init !== undefined);
    assert.ok(init.body instanceof FormData, 'sendDocument with a path must use FormData');
    assert.equal(typeof init.body, 'object', 'body must not be a JSON string');
    assert.equal(headerValue(init, 'content-type'), '', 'fetch must set the multipart boundary itself');
    const form = init.body;
    assert.equal(form.get('chat_id'), '123');
    assert.equal(form.get('caption'), 'تقرير');
    const uploaded = form.get('document');
    assert.ok(uploaded instanceof Blob, 'document must be uploaded as a Blob/File');
    assert.equal(await uploaded.text(), 'file-bytes');
    assert.equal((uploaded as File).name, 'report.pdf');
    assert.equal((uploaded as Blob).type, 'application/pdf');
    for (const [key, value] of form.entries()) {
      assert.equal(typeof value === 'string' && value.includes(dir), false, `${key} leaked the local path`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

t('client: only sendDocument absolute paths switch away from JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anu-telegram-json-'));
  try {
    const filePath = join(dir, 'note.txt');
    await writeFile(filePath, 'note');
    const { client, calls } = makeClient(() => jsonResponse({ ok: true, result: true }));
    await client.call('sendMessage', { chat_id: 1, text: filePath });
    await client.call('sendDocument', { chat_id: 1, document: 'telegram-file-id' });
    await client.call('sendPhoto', { chat_id: 1, photo: filePath });
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(typeof call.init.body, 'string');
      assert.equal(headerValue(call.init, 'content-type'), 'application/json');
    }
    assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { chat_id: 1, text: filePath });
    assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), { chat_id: 1, document: 'telegram-file-id' });
    assert.deepEqual(JSON.parse(String(calls[2]?.init.body)), { chat_id: 1, photo: filePath });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

t('client: outgoing files are capped at 10MiB by default and paths are validated', async () => {
  assert.equal(DEFAULT_MAX_UPLOAD_BYTES, 10 * 1024 * 1024);
  const dir = await mkdtemp(join(tmpdir(), 'anu-telegram-limit-'));
  try {
    const big = join(dir, 'big.bin');
    await writeFile(big, 'x'.repeat(64));
    const small = join(dir, 'small.bin');
    await writeFile(small, 'ok');
    const target = join(dir, 'target.bin');
    await writeFile(target, 'secret');
    const link = join(dir, 'link.bin');
    await symlink(target, link);

    const limited = makeClient(() => jsonResponse({ ok: true, result: true }), { maxUploadBytes: 8 });
    await assert.rejects(
      () => limited.client.call('sendDocument', { chat_id: 1, document: big }),
      (error: unknown) => error instanceof TelegramUploadError && error.reason === 'limit',
    );
    assert.equal(limited.calls.length, 0, 'an oversized upload must not reach the network');
    await assert.rejects(
      () => limited.client.call('sendDocument', { chat_id: 1, document: `${dir}/../outside.bin` }),
      (error: unknown) => error instanceof TelegramUploadError && error.reason === 'invalid-path',
    );
    await assert.rejects(
      () => limited.client.call('sendDocument', { chat_id: 1, document: link }),
      (error: unknown) => error instanceof TelegramUploadError && error.reason === 'invalid-path',
    );
    assert.equal(await limited.client.call('sendDocument', { chat_id: 1, document: small }), true);
    assert.equal(limited.calls.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('telegram gate marker', () => {
  assert.equal(failures.length, 0, `failed tests: ${failures.join(', ')}`);
  process.stdout.write('ANU_TELEGRAM_OK\n');
});
