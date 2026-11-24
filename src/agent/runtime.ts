/**
 * The only ANU agent runtime: `dsh`, driven exclusively over the DSH SDK
 * JSON-RPC stdio protocol. One runtime belongs to one user (one DSH_HOME and
 * one workspace); every run gets a fresh DSH session and never resumes one.
 */

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import type { AgentRunRequest, AgentRunResult, AgentRuntime } from '../contracts.js'
import { dshRequestHandler } from './approval.js'
import { assertPlainWorkspace, collectWorkspaceArtifacts } from './artifacts.js'
import { RunCollector } from './events.js'
import { buildDshProcessSpec, PROJECT_ROOT, type DshProcessSpec } from './launch.js'
import { buildPromptBlocks } from './prompt.js'
import {
  DshAbortError,
  DshProtocolError,
  DshTimeoutError,
  DshTransportError,
  isRecord,
  JsonRpcPeer,
  type JsonRpcNotification,
} from './protocol.js'

export interface DshInitializeResult {
  readonly serverInfo: { readonly name: string; readonly version: string }
}

export interface ChildProcessLike extends EventEmitter {
  readonly stdout: Readable
  readonly stdin: Writable
  readonly stderr: Readable
  readonly exitCode: number | null
  readonly signalCode: string | null
  kill(signal?: NodeJS.Signals): boolean
}

export type DshSpawnFactory = (spec: DshProcessSpec) => ChildProcessLike

export interface DshRuntimeOptions {
  readonly dshHome: string
  readonly workspace: string
  readonly skillsDir?: string
  readonly repoRoot?: string
  readonly configDir?: string
  readonly preferSource?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly initializeTimeoutMs?: number
  readonly runTimeoutMs?: number
  readonly shutdownTimeoutMs?: number
  readonly eofGraceMs?: number
  readonly termGraceMs?: number
  readonly killGraceMs?: number
  readonly spawnFactory?: DshSpawnFactory
}

export interface DshRuntime extends AgentRuntime {
  readonly name: 'dsh'
  initialize(signal?: AbortSignal): Promise<DshInitializeResult>
}

interface ActiveRun {
  readonly sessionId: string
  readonly collector: RunCollector
  reject(error: Error): void
}

const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000
const DEFAULT_RUN_TIMEOUT_MS = 600_000
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000
const DEFAULT_EOF_GRACE_MS = 4_000
const DEFAULT_TERM_GRACE_MS = 3_000
const DEFAULT_KILL_GRACE_MS = 3_000
const STDERR_LINE_LIMIT = 200

function abortError(): DshAbortError {
  return new DshAbortError()
}

function defaultSpawnFactory(spec: DshProcessSpec): ChildProcessLike {
  const child = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (child.stdout === null || child.stdin === null || child.stderr === null) {
    throw new DshTransportError('DSH subprocess did not expose all three stdio pipes')
  }
  return child as unknown as ChildProcessLike
}

/** Resolve and validate the OpenAI-compatible route ANU passes to DSH. */
export function modelRouteFromEnv(env: NodeJS.ProcessEnv): { provider: string; model: string } {
  const provider = env.ANU_MODEL_PROVIDER ?? 'anu-model'
  const model = env.ANU_MODEL_ID
  if (provider.length === 0) throw new Error('ANU_MODEL_PROVIDER must not be empty')
  if (model === undefined || model.length === 0) throw new Error('ANU_MODEL_ID is required to initialize DSH')
  if (env.ANU_MODEL_BASE_URL === undefined || env.ANU_MODEL_BASE_URL.length === 0) {
    throw new Error('ANU_MODEL_BASE_URL is required to initialize DSH')
  }
  if (env.ANU_MODEL_API_KEY === undefined || env.ANU_MODEL_API_KEY.length === 0) {
    throw new Error('ANU_MODEL_API_KEY is required to initialize DSH')
  }
  return { provider, model }
}

function waitForExit(child: ChildProcessLike, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise<boolean>((resolveWait) => {
    const onExit = (): void => {
      clearTimeout(timer)
      resolveWait(true)
    }
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      resolveWait(false)
    }, ms)
    timer.unref()
    child.once('exit', onExit)
  })
}

/**
 * Cooperative shutdown first, then stdin EOF, SIGTERM and SIGKILL. Every tier
 * has a bound and the ladder resolves only after an actual exit edge.
 */
export async function terminateDshChild(
  child: ChildProcessLike,
  peer: JsonRpcPeer | undefined,
  graces: { shutdownMs: number; eofMs: number; termMs: number; killMs: number },
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (peer !== undefined) {
    try {
      await peer.request('shutdown', undefined, { timeoutMs: graces.shutdownMs })
    } catch {
      // Teardown ladder below is authoritative for a runtime that cannot answer.
    }
  }
  peer?.close()
  try {
    child.stdin.end()
  } catch {
    // A dead pipe needs no cooperative close.
  }
  if (await waitForExit(child, graces.eofMs)) return
  try {
    child.kill('SIGTERM')
  } catch {
    // Continue to the forced tier.
  }
  if (await waitForExit(child, graces.termMs)) return
  try {
    child.kill('SIGKILL')
  } catch (error) {
    throw new DshTransportError('DSH SIGKILL failed', { cause: error })
  }
  if (await waitForExit(child, graces.killMs)) return
  throw new DshTransportError('DSH subprocess did not exit after SIGKILL')
}

class DshRuntimeImpl implements DshRuntime {
  readonly name = 'dsh' as const

  private readonly dshHome: string
  private readonly workspace: string
  private readonly skillsDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly repoRoot: string | undefined
  private readonly configDir: string | undefined
  private readonly preferSource: boolean
  private readonly spawnFactory: DshSpawnFactory
  private readonly initializeTimeoutMs: number
  private readonly runTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly eofGraceMs: number
  private readonly termGraceMs: number
  private readonly killGraceMs: number
  private readonly lifetime = new AbortController()

  private child: ChildProcessLike | undefined
  private peer: JsonRpcPeer | undefined
  private initResult: DshInitializeResult | undefined
  private active: ActiveRun | undefined
  /** Frames that arrived before the run subscribed; replayed in wire order. */
  private readonly earlyNotifications = new Map<string, JsonRpcNotification[]>()
  private closeTask: Promise<void> | undefined
  private restartTask: Promise<void> | undefined
  private closed = false
  private closing = false
  private spawnFailure: Error | undefined

  constructor(options: DshRuntimeOptions) {
    for (const [label, value] of [['dshHome', options.dshHome], ['workspace', options.workspace]] as const) {
      if (!isAbsolute(value)) throw new Error(`DSH ${label} must be an absolute path`)
    }
    this.workspace = assertPlainWorkspace(options.workspace)
    this.dshHome = resolve(options.dshHome)
    this.skillsDir = resolve(options.skillsDir ?? resolve(PROJECT_ROOT, 'skills'))
    if (!isAbsolute(this.skillsDir)) throw new Error('DSH skillsDir must be absolute')
    this.env = options.env ?? process.env
    this.repoRoot = options.repoRoot
    this.configDir = options.configDir
    this.preferSource = options.preferSource ?? false
    this.spawnFactory = options.spawnFactory ?? defaultSpawnFactory
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS
    this.runTimeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.eofGraceMs = options.eofGraceMs ?? DEFAULT_EOF_GRACE_MS
    this.termGraceMs = options.termGraceMs ?? DEFAULT_TERM_GRACE_MS
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    mkdirSync(this.dshHome, { recursive: true })
  }

  initialize(signal?: AbortSignal): Promise<DshInitializeResult> {
    if (this.initResult !== undefined) return Promise.resolve(this.initResult)
    return this.initializeOnce(signal)
  }

  private async initializeOnce(signal?: AbortSignal): Promise<DshInitializeResult> {
    if (this.closed) throw new DshTransportError('DSH runtime is closed')
    if (this.restartTask !== undefined) {
      await this.restartTask
      this.restartTask = undefined
    }
    if (this.spawnFailure !== undefined) throw this.spawnFailure
    const route = modelRouteFromEnv(this.env)
    this.start()
    const peer = this.peer
    if (peer === undefined) throw new DshTransportError('DSH runtime did not start')
    const result = await peer.request('initialize', {
      cwd: this.workspace,
      provider: route.provider,
      model: route.model,
      approvalRequests: true,
    }, { timeoutMs: this.initializeTimeoutMs, ...signal === undefined ? {} : { signal } })
    if (!isRecord(result) || !isRecord(result.serverInfo)
      || typeof result.serverInfo.name !== 'string' || typeof result.serverInfo.version !== 'string') {
      throw new DshProtocolError('DSH initialize returned no server identity')
    }
    const validated: DshInitializeResult = {
      serverInfo: { name: result.serverInfo.name, version: result.serverInfo.version },
    }
    this.initResult = validated
    return validated
  }

  async run(request: AgentRunRequest, signal?: AbortSignal): Promise<AgentRunResult> {
    if (this.closed) throw new DshTransportError('DSH runtime is closed')
    if (signal?.aborted === true) throw abortError()
    if (this.active !== undefined) throw new DshProtocolError('ANU worker runs DSH sessions serially')
    if (resolve(request.workspace) !== this.workspace) {
      throw new DshProtocolError('run workspace differs from this runtime workspace')
    }

    const startedAtMs = Date.now()
    const sessionId = randomUUID()
    const combinedSignal = signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([signal, this.lifetime.signal])
    if (combinedSignal.aborted) throw abortError()
    const { blocks, attachmentPaths } = buildPromptBlocks(request)
    await this.initialize(combinedSignal)

    const peer = this.peer
    if (peer === undefined) throw new DshTransportError('DSH runtime is not connected')

    let receipt: unknown
    try {
      receipt = await peer.request('session/prompt', { sessionId, contentBlocks: blocks }, {
        timeoutMs: this.runTimeoutMs,
        signal: combinedSignal,
      })
    } catch (error) {
      // There is no wire-level cancel: stop the child so orphan work cannot
      // continue after a timed-out or abandoned prompt.
      this.beginAbortAndRestart()
      throw error
    }
    if (!isRecord(receipt) || typeof receipt.messageId !== 'string' || receipt.messageId.length === 0) {
      this.beginAbortAndRestart()
      throw new DshProtocolError('DSH session/prompt returned no message id')
    }

    const collector = new RunCollector({ sessionId, messageId: receipt.messageId })
    for (const notification of this.earlyNotifications.get(sessionId) ?? []) collector.record(notification)
    this.earlyNotifications.delete(sessionId)
    let signalResolve: () => void = () => {}
    let signalReject: (error: Error) => void = () => {}
    const activeSignal = new Promise<void>((resolveWait, rejectWait) => {
      signalResolve = resolveWait
      signalReject = rejectWait
    })
    const rejectActive = (error: Error): void => { signalReject(error) }
    const active: ActiveRun = { sessionId, collector, reject: rejectActive }
    this.active = active
    const onActiveAbort = (): void => {
      const error = abortError()
      rejectActive(error)
      if (!this.closing) this.beginAbortAndRestart()
    }
    combinedSignal.addEventListener('abort', onActiveAbort, { once: true })
    if (combinedSignal.aborted) onActiveAbort()

    try {
      await Promise.race([
        collector.waitForIdle({ timeoutMs: this.runTimeoutMs, signal: combinedSignal }),
        activeSignal,
      ])
      if (collector.malformed > 0) {
        throw new DshProtocolError(`DSH emitted ${collector.malformed} malformed event frame(s)`)
      }
      if (collector.finishReason === 'error' && collector.text.length === 0) {
        throw new DshProtocolError('DSH turn ended in error without an assistant answer')
      }
      const artifacts = collectWorkspaceArtifacts({
        workspace: this.workspace,
        startedAtMs,
        attachmentPaths,
      })
      return { text: collector.text, artifacts }
    } catch (error) {
      if (error instanceof DshTimeoutError) void this.abortAndRestart()
      throw error
    } finally {
      combinedSignal.removeEventListener('abort', onActiveAbort)
      signalResolve()
      if (this.active === active) this.active = undefined
    }
  }

  close(): Promise<void> {
    this.closeTask ??= this.performClose()
    return this.closeTask
  }

  private start(): void {
    if (this.closed) throw new DshTransportError('DSH runtime is closed')
    if (this.child !== undefined && this.peer !== undefined) return
    const spec = buildDshProcessSpec({
      dshHome: this.dshHome,
      workspace: this.workspace,
      skillsDir: this.skillsDir,
      ...this.repoRoot === undefined ? {} : { repoRoot: this.repoRoot },
      ...this.configDir === undefined ? {} : { configDir: this.configDir },
      preferSource: this.preferSource,
      env: this.env,
    })
    const child = this.spawnFactory(spec)
    this.child = child
    this.spawnFailure = undefined
    this.initResult = undefined
    child.once('error', (error: Error) => {
      this.spawnFailure = error
      this.peer?.close(new DshTransportError(`DSH runtime failed to start: ${error.message}`))
    })
    child.once('exit', () => {
      this.peer?.close(new DshTransportError('DSH runtime exited'))
    })
    child.stderr.setEncoding('utf8')
    let stderrLines = 0
    child.stderr.on('data', () => {
      stderrLines++
      // Consume stderr so the child never blocks; never expose its content.
      if (stderrLines > STDERR_LINE_LIMIT) stderrLines = STDERR_LINE_LIMIT
    })

    const peer = new JsonRpcPeer({
      input: child.stdout,
      output: child.stdin,
      onRequest: (method, params) => dshRequestHandler(method, params),
      onNotification: (notification) => this.dispatch(notification),
      onClose: () => {
        if (this.active !== undefined) {
          const error = new DshTransportError('DSH runtime connection closed during a run')
          this.active.reject(error)
          this.active.collector.fail(error)
        }
      },
    })
    peer.start()
    this.peer = peer
  }

  private dispatch(notification: JsonRpcNotification): void {
    const sessionId = typeof notification.params.sessionId === 'string' ? notification.params.sessionId : undefined
    const active = this.active
    if (active !== undefined && sessionId === active.sessionId) {
      active.collector.record(notification)
      return
    }
    if (sessionId === undefined) return
    const queued = this.earlyNotifications.get(sessionId) ?? []
    if (queued.length >= 64) return
    queued.push(notification)
    this.earlyNotifications.set(sessionId, queued)
    if (this.earlyNotifications.size > 16) {
      const oldest = this.earlyNotifications.keys().next().value
      if (oldest !== undefined) this.earlyNotifications.delete(oldest)
    }
  }

  private beginAbortAndRestart(): void {
    this.restartTask ??= this.abortAndRestart()
  }

  private async abortAndRestart(): Promise<void> {
    const child = this.child
    const peer = this.peer
    if (child === undefined) return
    this.child = undefined
    this.peer = undefined
    this.initResult = undefined
    this.earlyNotifications.clear()
    try {
      await terminateDshChild(child, peer, {
        shutdownMs: this.shutdownTimeoutMs,
        eofMs: this.eofGraceMs,
        termMs: this.termGraceMs,
        killMs: this.killGraceMs,
      })
    } catch (error) {
      this.spawnFailure = error instanceof Error ? error : new DshTransportError(String(error))
    }
  }

  private async performClose(): Promise<void> {
    this.closed = true
    this.closing = true
    this.lifetime.abort(new DshAbortError('runtime closing'))
    if (this.active !== undefined) {
      const error = new DshTransportError('DSH runtime closed during a run')
      this.active.reject(error)
      this.active.collector.fail(error)
    }
    if (this.restartTask !== undefined) await this.restartTask
    const child = this.child
    const peer = this.peer
    this.child = undefined
    this.peer = undefined
    this.initResult = undefined
    this.earlyNotifications.clear()
    if (child === undefined) return
    await terminateDshChild(child, peer, {
      shutdownMs: this.shutdownTimeoutMs,
      eofMs: this.eofGraceMs,
      termMs: this.termGraceMs,
      killMs: this.killGraceMs,
    })
  }
}

/** Construct the DSH-only runtime. Options may be supplied by tests or the driver. */
export function createDshRuntime(options: DshRuntimeOptions): DshRuntime {
  return new DshRuntimeImpl(options)
}

/** Re-exported for typed launch consumers. */
export type { DshProcessSpec }
