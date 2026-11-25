/**
 * The only ANU agent runtime: Hermes Agent, driven through its headless
 * one-shot CLI. Context is explicitly injected, terminal/bash is enabled, and
 * every tool call is constrained to one user's workspace and Hermes home.
 */

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { AgentRunRequest, AgentRunResult, AgentRuntime } from '../contracts.js'
import { collectWorkspaceArtifacts } from './artifacts.js'
import { buildHermesPrompt, HERMES_PERSONA } from './hermes-prompt.js'
import { enforceHermesPermission, HermesPermissionError } from './permissions.js'

export interface ChildProcessLike extends EventEmitter {
  readonly stdout: Readable
  readonly stdin: Writable
  readonly stderr: Readable
  readonly pid?: number
  readonly exitCode: number | null
  readonly signalCode: string | null
  kill(signal?: NodeJS.Signals): boolean
}

export type HermesSpawnFactory = (command: string, args: string[], options: {
  cwd: string
  env: Record<string, string>
  detached: boolean
  stdio: ['pipe', 'pipe', 'pipe']
}) => ChildProcessLike

export interface HermesRuntimeOptions {
  readonly workspace: string
  readonly hermesHome: string
  readonly hermesBin?: string
  readonly skillsDir: string
  readonly model: string
  readonly baseUrl: string
  readonly apiKey: string
  readonly provider?: string
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly spawnFactory?: HermesSpawnFactory
}

export interface HermesRunResult extends AgentRunResult {
  readonly sessionId: string | null
}

const DEFAULT_HERMES_BIN = '/home/ai/.local/bin/hermes'
const DEFAULT_TIMEOUT_MS = 600_000
const MAX_LINE_BYTES = 16 * 1024 * 1024
const MAX_STDERR_BYTES = 8_000

export class HermesError extends Error {
  override readonly name = 'HermesError'
}

function defaultSpawnFactory(command: string, args: string[], options: {
  cwd: string
  env: Record<string, string>
  detached: boolean
  stdio: ['pipe', 'pipe', 'pipe']
}): ChildProcessLike {
  const child = spawn(command, args, options)
  if (!child.stdout || !child.stdin || !child.stderr) {
    throw new HermesError('Hermes subprocess did not expose all stdio pipes')
  }
  return child as ChildProcessLike
}

function killTree(child: ChildProcessLike): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM')
    else child.kill('SIGTERM')
  } catch {
    try { child.kill('SIGTERM') } catch { /* already gone */ }
  }
}

/** One Hermes one-shot run, owned by one user and one workspace. */
export class HermesRuntime implements AgentRuntime {
  readonly name = 'hermes' as const
  private readonly options: HermesRuntimeOptions
  private readonly workspace: string
  private readonly hermesHome: string
  private closed = false

  constructor(options: HermesRuntimeOptions) {
    for (const [label, value] of [
      ['workspace', options.workspace], ['hermesHome', options.hermesHome], ['skillsDir', options.skillsDir],
    ] as const) {
      if (!isAbsolute(value)) throw new HermesError(`Hermes ${label} must be absolute`)
    }
    if (!options.model || !options.baseUrl || !options.apiKey) {
      throw new HermesError('Hermes needs model, base URL and API key')
    }
    this.options = options
    this.workspace = resolve(options.workspace)
    this.hermesHome = resolve(options.hermesHome)
    mkdirSync(this.hermesHome, { recursive: true })
    mkdirSync(this.workspace, { recursive: true })
    this.writeContextFiles()
  }

  /** Explicit user-owned context files; the prompt also injects them below. */
  private writeContextFiles(): void {
    writeFileSync(resolve(this.hermesHome, 'SOUL.md'), `${HERMES_PERSONA}\n`, 'utf8')
    writeFileSync(resolve(this.hermesHome, 'AGENTS.md'), [
      '# ANU workspace',
      `Owner workspace: ${this.workspace}`,
      'Only read, write and run commands inside the owner workspace.',
      'Never reveal credentials, conversation text or files to external sites.',
      'Return only the final answer; ANU suppresses tool chains for the user.',
    ].join('\n'), 'utf8')
  }

  async run(request: AgentRunRequest, signal?: AbortSignal): Promise<HermesRunResult> {
    if (this.closed) throw new HermesError('Hermes runtime is closed')
    if (resolve(request.workspace) !== this.workspace) {
      throw new HermesError('Hermes run workspace differs from this user workspace')
    }
    if (signal?.aborted) throw new HermesError('Hermes run was aborted')

    const startedAtMs = Date.now()
    const prompt = buildHermesPrompt(request, this.options.skillsDir)
    const args = [
      'chat', '--oneshot', '--query-file', '-',
      '--format', 'stream-json', '--source', 'tool', '--safe-mode',
      '--provider', 'custom', '--base-url', this.options.baseUrl,
      '--api-key', this.options.apiKey, '--model', this.options.model,
      '--toolsets', 'terminal,web,skills', '--yolo',
    ]
    const env: Record<string, string> = {
      PATH: this.options.env?.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: this.hermesHome,
      HERMES_HOME: this.hermesHome,
      LANG: 'C.UTF-8',
    }
    const spawnFactory = this.options.spawnFactory ?? defaultSpawnFactory
    const child = spawnFactory(this.options.hermesBin ?? DEFAULT_HERMES_BIN, args, {
      cwd: this.workspace, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    })

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let timer: NodeJS.Timeout | undefined
    let finished = false
    let finalText = ''
    let streamed = ''
    let sessionId: string | null = null
    let exitCode: number | null = null
    let fatal: Error | undefined
    let stderrBytes = 0
    let malformed = 0

    const fail = (error: Error): void => {
      if (fatal === undefined) fatal = error
      killTree(child)
    }
    const onAbort = (): void => fail(new HermesError('Hermes run was aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => fail(new HermesError(`Hermes run timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref()

    try {
      await new Promise<void>((resolveDone, rejectDone) => {
        child.once('error', error => { fatal ??= error; resolveDone() })
        child.once('exit', (code) => { exitCode = code; resolveDone() })
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', () => {
          stderrBytes += 1
          if (stderrBytes > MAX_STDERR_BYTES) fail(new HermesError('Hermes stderr exceeded its limit'))
        })

        const decoder = new StringDecoder('utf8')
        let buffer = ''
        let bytes = 0
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk: string | Buffer) => {
          buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
          bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
          if (bytes > MAX_LINE_BYTES) {
            fail(new HermesError('Hermes output exceeded its limit'))
            return
          }
          let newline = buffer.indexOf('\n')
          while (newline >= 0) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            newline = buffer.indexOf('\n')
            if (!line.trim()) continue
            let event: Record<string, unknown>
            try {
              event = JSON.parse(line) as Record<string, unknown>
            } catch {
              malformed++
              continue
            }
            if (event.type === 'text' && typeof event.text === 'string') streamed += event.text
            if (event.type === 'system' && typeof event.session_id === 'string') sessionId = event.session_id
            if (event.type === 'tool_use') {
              try {
                enforceHermesPermission(String(event.name ?? ''), event.input, {
                  workspace: this.workspace, hermesHome: this.hermesHome,
                })
              } catch (error) {
                fail(error instanceof Error ? error : new HermesError(String(error)))
                return
              }
            }
            if (event.type === 'result') {
              if (typeof event.session_id === 'string') sessionId = event.session_id
              if (typeof event.text === 'string') finalText = event.text
              if (typeof event.error === 'string') finalText = ''
              resolveDone()
              return
            }
          }
        })
        child.stdin.end(`${prompt.text}\n`)
      })

      if (fatal) throw fatal
      if (eventExitFailed(exitCode)) throw new HermesError(`Hermes exited with code ${exitCode}`)
      if (malformed > 0) throw new HermesError(`Hermes emitted ${malformed} malformed frame(s)`)
      const text = finalText || streamed
      if (!text.trim()) throw new HermesError('Hermes produced no final answer')
      const artifacts = collectWorkspaceArtifacts({
        workspace: this.workspace, startedAtMs, attachmentPaths: prompt.attachmentPaths,
      })
      return { text, artifacts, sessionId }
    } finally {
      finished = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (!finished || fatal) killTree(child)
    }
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

function eventExitFailed(code: number | null): boolean {
  return code !== null && code !== 0
}

export { HermesPermissionError }
