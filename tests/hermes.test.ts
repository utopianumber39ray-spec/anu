import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, test } from 'node:test'
import type { AgentRunRequest } from '../src/contracts.js'
import {
  buildHermesPrompt,
  enforceHermesPermission,
  HermesPermissionError,
  HermesRuntime,
  type ChildProcessLike,
} from '../src/agent/index.js'

const ROOT = mkdtempSync(join(tmpdir(), 'anu-hermes-test-'))
let passed = 0
after(() => {
  try { rmSync(ROOT, { recursive: true, force: true }) } catch { /* best effort */ }
  if (passed === 5) console.log('ANU_HERMES_POLICY_OK')
})

function dir(name: string): string {
  const path = join(ROOT, name)
  mkdirSync(path, { recursive: true })
  return path
}

function env(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    ANU_MODEL_ID: 'test-model',
    ANU_MODEL_BASE_URL: 'http://127.0.0.1:9/v1',
    ANU_MODEL_API_KEY: 'test-key',
    UNRELATED_SECRET: 'must-not-leak',
  }
}

function request(workspace: string): AgentRunRequest {
  return {
    runId: 'run-1', userId: 'user-1', conversationId: 'conv-1',
    text: 'اكتب لي ملفاً وأخبرني بالنتيجة',
    history: [{ role: 'user', content: 'سؤال قديم' }, { role: 'assistant', content: 'رد قديم' }],
    attachments: [], workspace,
  }
}

class FakeChild extends EventEmitter implements ChildProcessLike {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: string | null = null
  readonly pid = 4242
  readonly prompt: string[] = []
  readonly args: string[]
  killed = false

  constructor(args: string[], private readonly onPrompt: (child: FakeChild) => void) {
    super()
    this.args = args
    let buffer = ''
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk: string) => {
      buffer += chunk
      if (!buffer.includes('\n')) return
      this.prompt.push(buffer.trim())
      this.onPrompt(this)
      this.stdout.write(`${JSON.stringify({ type: 'system', session_id: 's-1' })}\n`)
      this.stdout.write(`${JSON.stringify({ type: 'text', text: 'جارٍ الكتابة' })}\n`)
      this.stdout.write(`${JSON.stringify({ type: 'tool_use', name: 'terminal', input: { command: 'echo ok' } })}\n`)
      this.stdout.write(`${JSON.stringify({ type: 'result', session_id: 's-1', exit_code: 0, text: 'أنشأت الملف' })}\n`)
      this.stdout.end()
      this.exitCode = 0
      this.emit('exit', 0, null)
    })
  }

  kill(): boolean {
    this.killed = true
    this.exitCode = null
    this.signalCode = 'SIGTERM'
    this.emit('exit', null, 'SIGTERM')
    return true
  }
}

test('H1 context is injected explicitly: persona, skills, history and current message', () => {
  const skills = dir('skills')
  mkdirSync(join(skills, 'anu-identity'), { recursive: true })
  writeFileSync(join(skills, 'anu-identity', 'SKILL.md'), '---\nname: anu-identity\n---\nمهارة الهوية العربية')
  const workspace = dir('prompt-workspace')
  const result = buildHermesPrompt(request(workspace), skills)
  assert.match(result.text, /أنت «أنو»/)
  assert.match(result.text, /مهارة الهوية العربية/)
  assert.match(result.text, /سؤال قديم/)
  assert.match(result.text, /رد قديم/)
  assert.match(result.text, /اكتب لي ملفاً/)
  assert.match(result.text, /بيانات/)
  passed++
})

test('H2 permissions are scoped to user workspace: terminal and files stay inside', () => {
  const workspace = dir('scope-workspace')
  const hermesHome = dir('scope-home')
  const scope = { workspace, hermesHome }
  assert.doesNotThrow(() => enforceHermesPermission('terminal', { command: 'echo ok' }, scope))
  assert.doesNotThrow(() => enforceHermesPermission('write_file', { path: join(workspace, 'a.txt') }, scope))
  assert.throws(
    () => enforceHermesPermission('terminal', { command: 'cat /etc/passwd' }, scope),
    (error: unknown) => error instanceof HermesPermissionError,
  )
  assert.throws(
    () => enforceHermesPermission('write_file', { path: '/tmp/outside.txt' }, scope),
    (error: unknown) => error instanceof HermesPermissionError,
  )
  assert.throws(
    () => enforceHermesPermission('terminal', { command: 'ls ../other' }, scope),
    (error: unknown) => error instanceof HermesPermissionError,
  )
  assert.throws(
    () => enforceHermesPermission('web_fetch', { url: 'http://example.com' }, scope),
    (error: unknown) => error instanceof HermesPermissionError,
  )
  passed++
})

test('H3 Hermes one-shot enables terminal/bash and injects the full context', async () => {
  const workspace = dir('run-workspace')
  const hermesHome = dir('run-home')
  const skills = dir('run-skills')
  mkdirSync(join(skills, 'test-skill'), { recursive: true })
  writeFileSync(join(skills, 'test-skill', 'SKILL.md'), 'مهارة اختبار')
  let spawned: FakeChild | undefined
  const runtime = new HermesRuntime({
    workspace, hermesHome, skillsDir: skills,
    model: 'test-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key',
    env: env(),
    spawnFactory: (_command, args, _options) => {
      spawned = new FakeChild(args, child => {
        writeFileSync(join(workspace, 'result.txt'), 'ملف من Hermes')
      })
      return spawned
    },
  })
  try {
    const result = await runtime.run(request(workspace))
    assert.equal(result.text, 'أنشأت الملف')
    assert.deepEqual(result.artifacts.map(item => item.name), ['result.txt'])
    assert.equal(result.sessionId, 's-1')
    assert.ok(spawned?.args.includes('--yolo'))
    assert.ok(spawned?.args.includes('terminal,web,skills'))
    assert.ok(spawned?.args.includes('--format'))
    assert.match(spawned?.prompt[0] ?? '', /سؤال قديم/)
    assert.match(spawned?.prompt[0] ?? '', /مهارة اختبار/)
    await runtime.close()
  } finally {
    await runtime.close()
  }
  passed++
})

test('H4 a tool call outside the user project fails the run and kills the process', async () => {
  const workspace = dir('deny-workspace')
  const hermesHome = dir('deny-home')
  let spawned: FakeChild | undefined
  const runtime = new HermesRuntime({
    workspace, hermesHome, skillsDir: dir('deny-skills'),
    model: 'test-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key',
    env: env(),
    spawnFactory: (_command, args) => {
      spawned = new FakeChild(args, child => {
        child.stdout.write(`${JSON.stringify({ type: 'tool_use', name: 'write_file', input: { path: '/etc/passwd' } })}\n`)
      })
      return spawned
    },
  })
  await assert.rejects(runtime.run(request(workspace)), /outside this user's workspace/)
  assert.equal(spawned?.killed, true)
  await runtime.close()
  passed++
})

test('H5 child environment is allowlisted; unrelated secrets never reach Hermes', async () => {
  const workspace = dir('env-workspace')
  const hermesHome = dir('env-home')
  let captured: Record<string, string> | undefined
  const runtime = new HermesRuntime({
    workspace, hermesHome, skillsDir: dir('env-skills'),
    model: 'test-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key',
    env: env(),
    spawnFactory: (_command, _args, options) => {
      captured = options.env
      return new FakeChild([], () => undefined)
    },
  })
  await runtime.run(request(workspace))
  assert.equal(captured?.UNRELATED_SECRET, undefined)
  assert.equal(captured?.HERMES_HOME, hermesHome)
  assert.equal(captured?.HOME, hermesHome)
  await runtime.close()
  passed++
})
