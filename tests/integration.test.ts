import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApplication, type Application } from '../src/app.js';
import type {
  AgentRunRequest,
  AgentRunResult,
  AgentRuntime,
  AgentArtifact,
  SponsorProvider,
  TelegramApi,
} from '../src/contracts.js';
import { StaticSponsorProvider } from '../src/sponsor.js';
import { Store } from '../src/store.js';

const SECRET = 'integration_secret_1234567890_abcdefghijklmnopqrs';
const PATH = '/telegram/webhook';
const failures: string[] = [];
const roots: string[] = [];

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

class FakeRuntime implements AgentRuntime {
  readonly name = 'hermes' as const;
  readonly requests: AgentRunRequest[] = [];
  handler: (request: AgentRunRequest) => Promise<AgentRunResult> = async request => ({
    text: `رد: ${request.text}`,
    artifacts: [],
  });

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    this.requests.push(request);
    return this.handler(request);
  }

  async close(): Promise<void> {}
}

class FakeTelegram implements TelegramApi {
  readonly calls: Array<{ method: string; payload: Record<string, unknown> }> = [];

  async call<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, payload });
    return true as T;
  }

  async download(_fileId: string, destination: string): Promise<{ sizeBytes: number }> {
    const body = Buffer.from('وثيقة واردة');
    await writeFile(destination, body);
    return { sizeBytes: body.length };
  }
}

async function fixture(options: {
  runtime?: FakeRuntime;
  ads?: boolean;
  sponsor?: SponsorProvider;
} = {}): Promise<{ application: Application; runtime: FakeRuntime; telegram: FakeTelegram; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'anu-integration-'));
  roots.push(root);
  const runtime = options.runtime ?? new FakeRuntime();
  const telegram = new FakeTelegram();
  const application = createApplication({
    store: new Store(':memory:'),
    runtime,
    telegram,
    workspaceRoot: join(root, 'workspaces'),
    webhookSecret: SECRET,
    startWorker: true,
    sponsor: options.sponsor ?? new StaticSponsorProvider(options.ads === false ? '' : 'رسالة المعلن', 'https://sponsor.example/offer'),
  });
  return { application, runtime, telegram, root };
}

function rawMessage(updateId: number, externalId: string, text: string, extra = ''): string {
  return `{"update_id":${updateId},"message":{"message_id":${updateId},"from":{"id":${externalId},"is_bot":false,"first_name":"مستخدم"},"chat":{"id":${externalId},"type":"private"},"date":1760000000,"text":${JSON.stringify(text)}${extra}}}`;
}

async function inject(application: Application, payload: string, secret = SECRET) {
  return application.app.inject({
    method: 'POST',
    url: PATH,
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    payload,
  });
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

t('webhook is secret-protected, does not await Hermes, and deduplicates before a second run', async () => {
  let finish: ((result: AgentRunResult) => void) | undefined;
  const runtime = new FakeRuntime();
  runtime.handler = () => new Promise(resolve => { finish = resolve; });
  const { application, telegram } = await fixture({ runtime });
  try {
    const denied = await inject(application, rawMessage(1001, '9007199254740993', 'سري'), 'wrong');
    assert.equal(denied.statusCode, 401);
    assert.equal(runtime.requests.length, 0);

    const accepted = await inject(application, rawMessage(1001, '9007199254740993', 'سري'));
    assert.equal(accepted.statusCode, 200);
    assert.deepEqual(accepted.json(), { ok: true, duplicate: false });
    await waitFor(() => runtime.requests.length === 1, 'Hermes claim');
    assert.equal(telegram.calls.length, 0, 'model answer cannot precede model completion');

    const duplicate = await inject(application, rawMessage(1001, '9007199254740993', 'سري'));
    assert.equal(duplicate.statusCode, 200);
    assert.deepEqual(duplicate.json(), { ok: true, duplicate: true });
    assert.equal(runtime.requests.length, 1);

    assert.ok(finish);
    finish({ text: 'إجابة Hermes الحقيقية', artifacts: [] });
    await waitFor(() => telegram.calls.some(call => call.payload['text'] === 'إجابة Hermes الحقيقية'), 'answer delivery');
    assert.equal(application.store.counts().users, 1);
    assert.equal(application.store.counts().updates, 1);
    const saved = application.store.db.prepare("SELECT status FROM agent_runs").get();
    assert.equal(saved?.status, 'completed');
  } finally {
    await application.app.close();
  }
});

t('users have isolated history and workspaces while the worker remains serial', async () => {
  const { application, runtime } = await fixture();
  try {
    await inject(application, rawMessage(1101, '10001', 'سر المستخدم الأول'));
    await waitFor(() => runtime.requests.length === 1, 'first user');
    await waitFor(() => application.store.counts().queuedRuns === 0, 'first completion');
    await inject(application, rawMessage(1102, '20002', 'رسالة المستخدم الثاني'));
    await waitFor(() => runtime.requests.length === 2, 'second user');
    await waitFor(() => application.store.counts().queuedRuns === 0, 'second completion');
    await inject(application, rawMessage(1103, '10001', 'ما الذي قلته؟'));
    await waitFor(() => runtime.requests.length === 3, 'first user follow-up');
    await waitFor(() => application.store.counts().queuedRuns === 0, 'follow-up completion');

    assert.notEqual(runtime.requests[0]?.userId, runtime.requests[1]?.userId);
    assert.notEqual(runtime.requests[0]?.workspace, runtime.requests[1]?.workspace);
    assert.equal(runtime.requests[1]?.history.length, 0);
    const history = runtime.requests[2]?.history ?? [];
    assert.ok(history.some(message => message.content === 'سر المستخدم الأول'));
    assert.equal(history.some(message => message.content.includes('المستخدم الثاني')), false);
    assert.equal(application.store.counts().users, 2);
  } finally {
    await application.app.close();
  }
});

t('commands create a new context and sponsored content is separate, opt-in and absent from prompts', async () => {
  const { application, runtime, telegram } = await fixture();
  try {
    await inject(application, rawMessage(1201, '30003', '/ads on'));
    await waitFor(() => telegram.calls.length === 1, 'ads opt-in acknowledgement');
    await inject(application, rawMessage(1202, '30003', 'اكتب ملخصاً'));
    await waitFor(() => runtime.requests.length === 1, 'sponsored run');
    await waitFor(() => telegram.calls.some(call => String(call.payload['text'] ?? '').startsWith('📢 إعلان')), 'separate ad');

    const answerIndex = telegram.calls.findIndex(call => call.payload['text'] === 'رد: اكتب ملخصاً');
    const adIndex = telegram.calls.findIndex(call => String(call.payload['text'] ?? '').startsWith('📢 إعلان'));
    assert.ok(answerIndex >= 0 && adIndex === answerIndex + 1);
    assert.notEqual(answerIndex, adIndex);
    assert.equal(JSON.stringify(runtime.requests[0]).includes('رسالة المعلن'), false);
    assert.equal(JSON.stringify(runtime.requests[0]).includes('sponsor.example'), false);

    await inject(application, rawMessage(1203, '30003', '/new'));
    await inject(application, rawMessage(1204, '30003', '/ads off'));
    await inject(application, rawMessage(1205, '30003', 'سياق جديد'));
    await waitFor(() => runtime.requests.length === 2, 'new context run');
    await waitFor(() => application.store.counts().pendingOutbox === 0, 'all deliveries');
    assert.equal(runtime.requests[1]?.history.length, 0);
    assert.equal(telegram.calls.filter(call => String(call.payload['text'] ?? '').startsWith('📢 إعلان')).length, 1);
  } finally {
    await application.app.close();
  }
});

t('attachments stay scoped and generated files use the document outbox', async () => {
  const runtime = new FakeRuntime();
  runtime.handler = async request => {
    assert.equal(request.attachments.length, 1);
    const input = request.attachments[0]?.localPath;
    assert.ok(input);
    assert.equal(await readFile(input, 'utf8'), 'وثيقة واردة');
    const path = join(request.workspace, 'result.txt');
    await writeFile(path, 'ملف ناتج');
    const artifacts: AgentArtifact[] = [{ name: 'result.txt', path, mimeType: 'text/plain', sizeBytes: 9 }];
    return { text: 'أنشأت الملف', artifacts };
  };
  const { application, telegram } = await fixture({ runtime });
  try {
    const document = ',"document":{"file_id":"doc-file","file_unique_id":"doc-unique","file_name":"input.txt","mime_type":"text/plain","file_size":20},"caption":"لخص الملف"';
    // Caption normalization requires the caption key; text remains absent.
    const raw = rawMessage(1301, '40004', '', `,"caption":"لخص الملف"${document.replace(',"caption":"لخص الملف"', '')}`)
      .replace(',"text":""', '');
    const response = await inject(application, raw);
    assert.equal(response.statusCode, 200);
    await waitFor(() => telegram.calls.some(call => call.method === 'sendDocument'), 'artifact delivery');
    const outgoing = telegram.calls.find(call => call.method === 'sendDocument');
    assert.ok(String(outgoing?.payload['document'] ?? '').endsWith('/result.txt'));
    assert.equal(runtime.requests[0]?.text, 'لخص الملف');
  } finally {
    await application.app.close();
  }
});

t('model failure is recorded honestly and produces no fabricated agent answer', async () => {
  const runtime = new FakeRuntime();
  runtime.handler = async () => { throw new Error('private upstream failure'); };
  const { application, telegram } = await fixture({ runtime });
  try {
    await inject(application, rawMessage(1401, '50005', 'طلب سيفشل'));
    await waitFor(() => telegram.calls.length === 1, 'failure notice');
    assert.match(String(telegram.calls[0]?.payload['text']), /تعذر إكمال الطلب/);
    assert.equal(JSON.stringify(telegram.calls).includes('private upstream failure'), false);
    assert.equal(JSON.stringify(telegram.calls).includes('رد:'), false);
    const run = application.store.db.prepare('SELECT status FROM agent_runs').get();
    assert.equal(run?.status, 'failed');
  } finally {
    await application.app.close();
  }
});

t('sponsor failure cannot invalidate or replace a completed Hermes answer', async () => {
  const sponsor: SponsorProvider = { next: async () => { throw new Error('advertiser unavailable'); } };
  const { application, telegram } = await fixture({ sponsor });
  try {
    await inject(application, rawMessage(1501, '60006', '/ads on'));
    await waitFor(() => telegram.calls.length === 1, 'opt-in before sponsor failure');
    await inject(application, rawMessage(1502, '60006', 'أجبني'));
    await waitFor(() => telegram.calls.some(call => call.payload['text'] === 'رد: أجبني'), 'real answer despite sponsor');
    assert.equal(JSON.stringify(telegram.calls).includes('تعذر إكمال الطلب'), false);
    assert.equal(JSON.stringify(telegram.calls).includes('advertiser unavailable'), false);
    const run = application.store.db.prepare('SELECT status FROM agent_runs').get();
    assert.equal(run?.status, 'completed');
  } finally {
    await application.app.close();
  }
});

t('unsupported media notice uses durable deduplicated outbox delivery', async () => {
  const { application, telegram, runtime } = await fixture();
  try {
    const raw = rawMessage(1601, '70007', '', ',"voice":{"file_id":"voice-file","file_unique_id":"voice-unique","duration":1}')
      .replace(',"text":""', '');
    assert.equal((await inject(application, raw)).statusCode, 200);
    await waitFor(() => telegram.calls.length === 1, 'unsupported notice');
    const duplicate = await inject(application, raw);
    assert.deepEqual(duplicate.json(), { ok: true, duplicate: true });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(telegram.calls.length, 1);
    assert.equal(runtime.requests.length, 0);
    assert.match(String(telegram.calls[0]?.payload['text']), /غير مدعوم/);
    const outbox = application.store.db.prepare('SELECT status, dedupe_key FROM outbox').get();
    assert.equal(outbox?.status, 'sent');
    assert.equal(outbox?.dedupe_key, 'unsupported:1601');
  } finally {
    await application.app.close();
  }
});

test('integration cleanup and gate marker', async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  assert.equal(failures.length, 0, `failed tests: ${failures.join(', ')}`);
  process.stdout.write('ANU_INTEGRATION_OK\n');
});
