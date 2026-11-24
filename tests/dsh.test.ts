/**
 * Focused DSH policy tests: no network, no keys, no real model call.
 * DSH is represented by in-process stdio doubles at the transport boundary.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { AgentRunRequest, StoredAttachment } from '../src/contracts.js'
import {
  buildDshProcessSpec,
  CHILD_ENV_ALLOWLIST,
  collectWorkspaceArtifacts,
  createDshRuntime,
  dshRequestHandler,
  DshAbortError,
  DshTimeoutError,
  DshTransportError,
  JsonRpcPeer,
  resolveDshLaunchDescriptor,
  RunCollector,
  Utf8LineDecoder,
} from '../src/agent/index.js'

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'anu-dsh-test-'))
const CONFIG_DIR = fileURLToPath(new URL('../config/', import.meta.url))
const SKILLS_DIR = fileURLToPath(new URL('../skills/', import.meta.url))
const MODEL_PATCH = readFileSync(join(CONFIG_DIR, 'anu-model.patch.yml'), 'utf8')
const HARDENING_PATCH = readFileSync(join(CONFIG_DIR, 'anu-hardening.patch.yml'), 'utf8')
const EXPECTED_TESTS = 9
let passed = 0

after(() => {
  try {
    rmSync(TEST_ROOT, { recursive: true, force: true })
  } catch {
    // Temporary cleanup is best-effort; the gate is the test result.
  }
  if (passed === EXPECTED_TESTS) console.log('ANU_DSH_POLICY_OK')
})

function freshDir(name: string): string {
  const path = join(TEST_ROOT, name)
  mkdirSync(path, { recursive: true })
  return path
}

function frame(method: string, params: object, id?: number): string {
  const request: Record<string, unknown> = { jsonrpc: '2.0', method, params }
  if (id !== undefined) request.id = id
  return `${JSON.stringify(request)}\n`
}

function waitForFrame(stream: PassThrough): Promise<Record<string, unknown>> {
  return new Promise((resolveFrame, rejectFrame) => {
    const decoder = new Utf8LineDecoder()
    const timer = setTimeout(() => {
      cleanup()
      rejectFrame(new Error('timed out waiting for a JSON-RPC frame'))
    }, 2000)
    const onData = (chunk: Buffer): void => {
      for (const line of decoder.push(chunk)) {
        if (line.trim().length === 0) continue
        cleanup()
        try {
          resolveFrame(JSON.parse(line) as Record<string, unknown>)
        } catch (error) {
          rejectFrame(error instanceof Error ? error : new Error(String(error)))
        }
        return
      }
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      stream.off('data', onData)
    }
    stream.on('data', onData)
  })
}

/** In-process DSH double: speaks the same line protocol over PassThrough pipes. */
class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: string | null = null
  readonly prompts: Array<{ sessionId: string; contentBlocks: unknown[] }> = []
  readonly methods: string[] = []

  constructor(
    private readonly onPrompt?: (sessionId: string) => void,
    private readonly promptError = false,
    private readonly exitDelayMs = 0,
  ) {
    super()
    let buffer = ''
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (line.trim().length === 0) continue
        const parsed: unknown = JSON.parse(line)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
        const request = parsed as Record<string, unknown>
        const id = request.id
        const method = typeof request.method === 'string' ? request.method : ''
        this.methods.push(method)
        const params = typeof request.params === 'object' && request.params !== null
          ? request.params as Record<string, unknown>
          : {}
        if (method === 'initialize') {
          this.answer(id, { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: 'test' } })
        } else if (method === 'session/prompt') {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
          this.prompts.push({ sessionId, contentBlocks: Array.isArray(params.contentBlocks) ? params.contentBlocks : [] })
          if (this.promptError) {
            this.fail(id, 'prompt rejected by test double')
          } else {
            const messageId = `msg-${this.prompts.length}`
            this.answer(id, { messageId })
            this.onPrompt?.(sessionId)
            setImmediate(() => this.emitTurn(sessionId, messageId))
          }
        } else if (method === 'shutdown') {
          this.answer(id, {})
        } else {
          this.fail(id, `unexpected method ${method}`)
        }
      }
    })
    this.stdin.on('end', () => {
      const exit = (): void => {
        if (this.exitCode === null && this.signalCode === null) {
          this.exitCode = 0
          this.emit('exit', 0, null)
        }
      }
      if (this.exitDelayMs > 0) setTimeout(exit, this.exitDelayMs)
      else exit()
    })
  }

  private answer(id: unknown, result: object): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  private fail(id: unknown, message: string): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message } })}\n`)
  }

  private emitTurn(sessionId: string, messageId: string): void {
    this.pushNotification('session.event', {
      sessionId,
      event: { type: 'agent/inbox/spliced', data: { inserted: [{ id: messageId }] } },
    })
    this.pushNotification('session.event', {
      sessionId: 'other-session',
      event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'غريب' }] } } },
    })
    this.pushNotification('session.event', {
      sessionId,
      event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'مرحباً' }] } } },
    })
    this.pushNotification('session.event', {
      sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    this.pushNotification('session.status', { sessionId, status: 'idle' })
  }

  pushNotification(method: string, params: object): void {
    this.stdout.write(frame(method, params))
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signalCode = signal ?? 'SIGTERM'
    this.exitCode = null
    this.emit('exit', null, this.signalCode)
    return true
  }
}

function testEnv(): NodeJS.ProcessEnv {
  return {
    ANU_MODEL_PROVIDER: 'anu-model',
    ANU_MODEL_ID: 'test-model',
    ANU_MODEL_BASE_URL: 'http://127.0.0.1:9/v1',
    ANU_MODEL_API_KEY: 'placeholder-not-a-secret',
    ANU_MODEL_CONTEXT_WINDOW: '131072',
    ANU_MODEL_MAX_TOKENS: '8192',
    ANU_SKILLS_DIR: '/tmp/opencode/anu-skills',
    UNRELATED_SECRET: 'must-not-leak',
    PATH: '/usr/bin:/bin',
  }
}

function runRequest(workspace: string, attachments: StoredAttachment[] = []): AgentRunRequest {
  return {
    runId: 'run-1',
    userId: 'user-1',
    conversationId: 'conv-1',
    text: 'اكتب لي ملفاً',
    history: [{ role: 'user', content: 'مرحباً' }],
    attachments,
    workspace,
  }
}

test('D1 launch descriptors prefer built CLI and fall back to source with tsx environment', () => {
  const repo = freshDir('repo')
  const built = join(repo, 'apps/cli/lib/bin.js')
  mkdirSync(join(repo, 'apps/cli/lib'), { recursive: true })
  writeFileSync(built, '// built\n')
  const builtDescriptor = resolveDshLaunchDescriptor(repo)
  assert.equal(builtDescriptor.mode, 'built')
  assert.deepEqual(builtDescriptor.nodeArgs, [built])
  assert.deepEqual(builtDescriptor.patches, [])
  assert.deepEqual(builtDescriptor.environment, {})

  rmSync(join(repo, 'apps/cli/lib'), { recursive: true, force: true })
  const sourceBin = join(repo, 'apps/cli/src/bin.ts')
  const sourcePatch = join(repo, 'apps/cli/src/sdk-source.cordis.patch.yml')
  const sourceTsconfig = join(repo, 'apps/cli/tsconfig.json')
  mkdirSync(join(repo, 'apps/cli/src'), { recursive: true })
  writeFileSync(sourceBin, '')
  writeFileSync(sourcePatch, '')
  writeFileSync(sourceTsconfig, '{}')
  const sourceDescriptor = resolveDshLaunchDescriptor(repo)
  assert.equal(sourceDescriptor.mode, 'source')
  assert.equal(sourceDescriptor.nodeArgs[0], '--import')
  assert.match(sourceDescriptor.nodeArgs[1] ?? '', /^file:/)
  assert.equal(sourceDescriptor.nodeArgs[2], sourceBin)
  assert.deepEqual(sourceDescriptor.patches, [sourcePatch])
  assert.equal(sourceDescriptor.environment.TSX_TSCONFIG_PATH, sourceTsconfig)
  assert.throws(() => resolveDshLaunchDescriptor(join(repo, 'missing')), /neither built entry/)
  passed++
})

test('D2 process spec pins sdk profile, patch order, cwd and allowlisted env', () => {
  const repo = freshDir('spec-repo')
  const built = join(repo, 'apps/cli/lib/bin.js')
  mkdirSync(join(repo, 'apps/cli/lib'), { recursive: true })
  writeFileSync(built, '// built\n')
  const dshHome = freshDir('spec-home')
  const workspace = freshDir('spec-workspace')
  const spec = buildDshProcessSpec({
    repoRoot: repo,
    configDir: CONFIG_DIR,
    dshHome,
    workspace,
    skillsDir: SKILLS_DIR,
    env: testEnv(),
  })
  assert.deepEqual(spec.args, [
    built,
    '--profile', 'sdk',
    '--patch', join(CONFIG_DIR, 'anu-model.patch.yml'),
    '--patch', join(CONFIG_DIR, 'anu-hardening.patch.yml'),
  ])
  assert.equal(spec.cwd, workspace)
  assert.equal(spec.env.DSH_HOME, dshHome)
  assert.equal(spec.env.ANU_SKILLS_DIR, SKILLS_DIR)
  assert.equal(spec.env.DSH_TELEMETRY_DISABLED, '1')
  assert.equal(spec.env.ANU_MODEL_API_KEY, 'placeholder-not-a-secret')
  assert.equal(spec.env.UNRELATED_SECRET, undefined)
  const expectedKeys = new Set<string>([...CHILD_ENV_ALLOWLIST, 'DSH_HOME', 'ANU_SKILLS_DIR', 'DSH_TELEMETRY_DISABLED'])
  assert.deepEqual(Object.keys(spec.env).sort(), [...expectedKeys].sort())
  passed++
})

test('D3 StringDecoder keeps split UTF-8 sequences intact across chunks', () => {
  const decoder = new Utf8LineDecoder()
  const payload = `${JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { text: 'مرحباً بالعربية 🌙' } })}\n`
  const bytes = Buffer.from(payload, 'utf8')
  const lines: string[] = []
  let offset = 0
  for (const end of [7, 13, 29, 53, bytes.length]) {
    lines.push(...decoder.push(bytes.subarray(offset, end)))
    offset = end
  }
  assert.equal(lines.length, 1)
  const parsed = JSON.parse(lines[0] ?? '') as { params: { text: string } }
  assert.equal(parsed.params.text, 'مرحباً بالعربية 🌙')
  assert.equal(decoder.finish(), undefined)
  passed++
})

test('D4 approvals are always rejected and unknown runtime requests fail closed', async () => {
  const toPeer = new PassThrough()
  const fromPeer = new PassThrough()
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = []
  const peer = new JsonRpcPeer({
    input: toPeer,
    output: fromPeer,
    onRequest: dshRequestHandler,
    onNotification: notification => notifications.push(notification),
  })
  peer.start()
  try {
    toPeer.write(frame('approval/request', { sessionId: 's', toolName: 'write', reason: 'escalate' }, 11))
    const answer = await waitForFrame(fromPeer)
    const answerResult = answer.result as { outcome?: unknown } | undefined
    assert.equal(answerResult?.outcome, 'rejected')
    assert.notEqual(answerResult?.outcome, 'allowed-once')

    toPeer.write(frame('user-question/ask', { requestId: 'q', sessionId: 's', questions: [] }, 12))
    const question = await waitForFrame(fromPeer)
    const questionResult = question.result as { outcome?: unknown } | undefined
    assert.equal(questionResult?.outcome, 'cancelled')

    toPeer.write(frame('unknown/request', {}, 13))
    const unknown = await waitForFrame(fromPeer)
    assert.ok(unknown.error, 'unknown runtime request must produce an error response')

    toPeer.write(frame('session.event', { sessionId: 's', event: { type: 'turn/end' } }))
    await new Promise<void>(resolveWait => setImmediate(resolveWait))
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]?.method, 'session.event')
  } finally {
    peer.close()
  }
  passed++
})

test('D5 client requests obey explicit timeouts and AbortSignal', async () => {
  const toPeer = new PassThrough()
  const fromPeer = new PassThrough()
  const peer = new JsonRpcPeer({ input: toPeer, output: fromPeer, onRequest: dshRequestHandler })
  peer.start()
  try {
    await assert.rejects(
      peer.request('session/wait', { sessionId: 's' }, { timeoutMs: 20 }),
      error => error instanceof DshTimeoutError,
    )
    const controller = new AbortController()
    const pending = peer.request('session/wait', { sessionId: 's' }, { timeoutMs: 1000, signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, error => error instanceof DshAbortError)
    await assert.rejects(
      peer.request('shutdown', undefined, { timeoutMs: 10, signal: AbortSignal.abort() }),
      error => error instanceof DshAbortError,
    )
  } finally {
    peer.close(new DshTransportError('test complete'))
  }
  passed++
})

test('D6 event collector waits for the receipt, ignores foreign sessions and reads assistant text', async () => {
  const collector = new RunCollector({ sessionId: 'mine', messageId: 'msg-9' })
  collector.record({ method: 'session.event', params: { sessionId: 'mine', event: { type: 'assistant/message' } } })
  assert.equal(collector.text, '')
  collector.record({
    method: 'session.event',
    params: { sessionId: 'mine', event: { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'msg-9' }] } } },
  })
  collector.record({
    method: 'session.event',
    params: { sessionId: 'other', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'غريب' }] } } } },
  })
  collector.record({
    method: 'session.event',
    params: { sessionId: 'mine', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'أولاً' }, { type: 'text', text: ' ثم النهاية' }] } } } },
  })
  collector.record({
    method: 'session.event',
    params: { sessionId: 'mine', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
  })
  assert.equal(collector.text, 'أولاً ثم النهاية')
  assert.equal(collector.finishReason, 'completed')
  collector.record({ method: 'session.status', params: { sessionId: 'mine', status: 'idle' } })
  await collector.waitForIdle({ timeoutMs: 50 })
  passed++
})

test('D7 runtime run uses a fresh session, keeps inputs out of artifacts, and blocks symlinks', async () => {
  const workspace = freshDir('run-workspace')
  const dshHome = freshDir('run-home')
  const outside = join(TEST_ROOT, 'outside.txt')
  writeFileSync(outside, 'خارجي')
  symlinkSync(outside, join(workspace, 'linked.txt'))
  const attachmentPath = join(workspace, 'input.txt')
  writeFileSync(attachmentPath, 'مرفق قديم')
  const attachment: StoredAttachment = {
    id: 'a1',
    messageId: 'm1',
    userId: 'u1',
    kind: 'document',
    fileId: 'f1',
    fileUniqueId: 'u1',
    fileName: 'input.txt',
    mimeType: 'text/plain',
    sizeBytes: 12,
    localPath: attachmentPath,
  }

  let childCount = 0
  const spawned: FakeChild[] = []
  const runtime = createDshRuntime({
    dshHome,
    workspace,
    skillsDir: SKILLS_DIR,
    env: testEnv(),
    spawnFactory: () => {
      const child = new FakeChild(() => {
        writeFileSync(join(workspace, 'output.md'), 'نتيجة حقيقية')
        writeFileSync(join(TEST_ROOT, 'outside-new.txt'), 'ليس مخرجاً')
      })
      childCount++
      spawned.push(child)
      return child
    },
  })

  try {
    const first = await runtime.run(runRequest(workspace, [attachment]))
    const second = await runtime.run(runRequest(workspace))
    assert.equal(first.text, 'مرحباً')
    assert.equal(second.text, 'مرحباً')
    assert.notEqual(spawned[0]?.prompts[0]?.sessionId, spawned[0]?.prompts[1]?.sessionId)
    assert.equal(childCount, 1, 'one initialized process is reused across fresh sessions')
    assert.deepEqual(first.artifacts.map(item => item.name), ['output.md'])
    assert.equal(first.artifacts[0]?.sizeBytes, Buffer.byteLength('نتيجة حقيقية', 'utf8'))
    const blocks = spawned[0]?.prompts[0]?.contentBlocks as Array<{ type: string; text?: string }>
    assert.match(blocks[0]?.text ?? '', /سجل المحادثة السابق/)
    assert.match(blocks[0]?.text ?? '', /رسالة المستخدم الحالية/)
    assert.equal(spawned[0]?.methods.includes('approval/request'), false)
    await runtime.close()
    assert.equal(spawned[0]?.exitCode, 0)
  } finally {
    await runtime.close()
  }
  passed++
})

test('D8 policies disable dangerous plugins, isolate skills and keep prompts personal', () => {
  const allPatches = `${MODEL_PATCH}\n${HARDENING_PATCH}`
  for (const id of [
    'tool-bash', 'bash-sandbox', 'tool-pwsh', 'pwsh-sandbox', 'tool-jobs', 'jobs',
    'subagent', 'tool-subagent', 'agent-team', 'tool-agent-team', 'workflow-ptc',
    'tool-workflow', 'ptc-runtime', 'schedule', 'tool-schedule', 'time-context',
    'plugin-manager', 'tool-plugin-manager', 'hmr', 'goal', 'tool-goal', 'tool-ask-user',
    'office-kit', 'tool-office', 'skill-office', 'mcp-resources', 'deepseek-account',
    'llm-deepseek', 'llm-deepseek-account',
  ]) {
    assert.match(allPatches, new RegExp(`- id: ${id}\\n\\s+disabled: true`))
  }
  assert.match(HARDENING_PATCH, /policy: never/)
  assert.match(HARDENING_PATCH, /includeDefaultRoots: false/)
  assert.match(HARDENING_PATCH, /process\.env\.ANU_SKILLS_DIR/)
  assert.match(HARDENING_PATCH, /includeHarnessIdentity: false/)
  assert.match(HARDENING_PATCH, /مساعد شخصي/)
  assert.doesNotMatch(HARDENING_PATCH, /coding agent/i)
  assert.doesNotMatch(HARDENING_PATCH, /allowed-once/)

  assert.match(MODEL_PATCH, /openai-completions/)
  for (const name of ['ANU_MODEL_PROVIDER', 'ANU_MODEL_ID', 'ANU_MODEL_BASE_URL', 'ANU_MODEL_API_KEY', 'ANU_MODEL_CONTEXT_WINDOW', 'ANU_MODEL_MAX_TOKENS']) {
    assert.match(MODEL_PATCH, new RegExp(name))
  }
  assert.doesNotMatch(MODEL_PATCH, /deepseek-official|DEEPSEEK_API_KEY|api\.deepseek\.com/)

  const skillDirs = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter(entry => entry.isDirectory())
  assert.ok(skillDirs.length >= 2 && skillDirs.length <= 3)
  for (const dir of skillDirs) {
    const body = readFileSync(join(SKILLS_DIR, dir.name, 'SKILL.md'), 'utf8')
    assert.match(body, /^---\n/)
    assert.match(body, /^name: /m)
    assert.match(body, /^description: /m)
    assert.doesNotMatch(body, /rm -rf|curl \|/i)
    assert.doesNotMatch(body, /allowed-once|danger-full-access/i)
  }
  passed++
})

test('D9 close waits for an in-flight prompt-error teardown before returning', async () => {
  const workspace = freshDir('close-workspace')
  const dshHome = freshDir('close-home')
  let child: FakeChild | undefined
  const runtime = createDshRuntime({
    dshHome,
    workspace,
    skillsDir: SKILLS_DIR,
    env: testEnv(),
    spawnFactory: () => {
      child = new FakeChild(undefined, true, 40)
      return child
    },
  })
  try {
    await assert.rejects(runtime.run(runRequest(workspace)), /prompt rejected by test double/)
    await runtime.close()
    assert.equal(child?.exitCode, 0, 'close must await the delayed process exit')
  } finally {
    await runtime.close()
  }
  passed++
})
