import { mkdirSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { AgentRunRequest, AgentRunResult, AgentRuntime } from '../contracts.js'
import { createDshRuntime, modelRouteFromEnv, type DshRuntime } from './runtime.js'
import { DEFAULT_DSH_REPO, PROJECT_ROOT, resolveDshLaunchDescriptor } from './launch.js'

export interface DshRuntimeRouterOptions {
  readonly dshHomeRoot: string
  readonly repoRoot?: string
  readonly configDir?: string
  readonly skillsDir?: string
  readonly preferSource?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly initializeTimeoutMs?: number
  readonly runTimeoutMs?: number
}

/**
 * Routes serial ANU runs to the sole DSH engine. DSH_HOME persists per user;
 * each run receives its own workspace, session and subprocess. No alternative
 * engine or synthetic answer path exists here.
 */
export class DshRuntimeRouter implements AgentRuntime {
  readonly name = 'dsh' as const
  private readonly options: DshRuntimeRouterOptions
  private readonly dshHomeRoot: string
  private readonly env: NodeJS.ProcessEnv
  private active: DshRuntime | undefined
  private closed = false

  constructor(options: DshRuntimeRouterOptions) {
    if (!isAbsolute(options.dshHomeRoot)) throw new Error('ANU_DSH_HOME_ROOT must resolve to an absolute path')
    this.options = options
    this.dshHomeRoot = resolve(options.dshHomeRoot)
    this.env = options.env ?? process.env
    // Fail before opening Telegram if the only model route or DSH entry is absent.
    modelRouteFromEnv(this.env)
    resolveDshLaunchDescriptor(options.repoRoot ?? DEFAULT_DSH_REPO, options.preferSource ?? false)
    mkdirSync(this.dshHomeRoot, { recursive: true })
  }

  async run(request: AgentRunRequest, signal?: AbortSignal): Promise<AgentRunResult> {
    if (this.closed) throw new Error('DSH runtime router is closed')
    if (this.active !== undefined) throw new Error('ANU worker must run DSH serially')
    const dshHome = resolve(this.dshHomeRoot, request.userId)
    if (!dshHome.startsWith(`${this.dshHomeRoot}/`)) throw new Error('INVALID_DSH_HOME')
    mkdirSync(dshHome, { recursive: true })
    const runtime = createDshRuntime({
      dshHome,
      workspace: request.workspace,
      env: this.env,
      repoRoot: this.options.repoRoot ?? DEFAULT_DSH_REPO,
      configDir: this.options.configDir ?? resolve(PROJECT_ROOT, 'config'),
      skillsDir: this.options.skillsDir ?? resolve(PROJECT_ROOT, 'skills'),
      preferSource: this.options.preferSource ?? false,
      ...this.options.initializeTimeoutMs === undefined ? {} : { initializeTimeoutMs: this.options.initializeTimeoutMs },
      ...this.options.runTimeoutMs === undefined ? {} : { runTimeoutMs: this.options.runTimeoutMs },
    })
    this.active = runtime
    try {
      return await runtime.run(request, signal)
    } finally {
      if (this.active === runtime) this.active = undefined
      await runtime.close()
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.active?.close()
  }
}
