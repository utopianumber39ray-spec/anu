import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { AgentRunRequest, AgentRunResult, AgentRuntime } from '../contracts.js'
import { HermesRuntime, type HermesRuntimeOptions } from './hermes.js'

export interface HermesRouterOptions {
  readonly hermesHomeRoot: string
  readonly skillsDir?: string
  readonly hermesBin?: string
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
}

/** Serial router: one Hermes process per run, persistent home per user. */
export class HermesRouter implements AgentRuntime {
  readonly name = 'hermes' as const
  private readonly options: HermesRouterOptions
  private readonly hermesHomeRoot: string
  private readonly env: NodeJS.ProcessEnv
  private active: HermesRuntime | undefined
  private closed = false

  constructor(options: HermesRouterOptions) {
    if (!isAbsolute(options.hermesHomeRoot)) throw new Error('ANU_HERMES_HOME_ROOT must be absolute')
    const bin = options.hermesBin ?? '/home/ai/.local/bin/hermes'
    if (!existsSync(bin)) throw new Error(`Hermes executable is missing: ${bin}`)
    const env = options.env ?? process.env
    for (const key of ['ANU_MODEL_ID', 'ANU_MODEL_BASE_URL', 'ANU_MODEL_API_KEY'] as const) {
      if (!env[key]) throw new Error(`${key} is required to start Hermes`)
    }
    this.options = options
    this.hermesHomeRoot = resolve(options.hermesHomeRoot)
    this.env = env
    mkdirSync(this.hermesHomeRoot, { recursive: true })
  }

  async run(request: AgentRunRequest, signal?: AbortSignal): Promise<AgentRunResult> {
    if (this.closed) throw new Error('Hermes router is closed')
    if (this.active !== undefined) throw new Error('ANU worker must run Hermes serially')
    const hermesHome = resolve(this.hermesHomeRoot, request.userId)
    if (!hermesHome.startsWith(`${this.hermesHomeRoot}/`)) throw new Error('INVALID_HERMES_HOME')
    const runtimeOptions: HermesRuntimeOptions = {
      workspace: request.workspace,
      hermesHome,
      skillsDir: this.options.skillsDir ?? resolve(process.cwd(), 'skills'),
      hermesBin: this.options.hermesBin ?? '/home/ai/.local/bin/hermes',
      model: this.env.ANU_MODEL_ID!,
      baseUrl: this.env.ANU_MODEL_BASE_URL!,
      apiKey: this.env.ANU_MODEL_API_KEY!,
      provider: 'custom',
      env: this.env,
      ...this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs },
    }
    const runtime = new HermesRuntime(runtimeOptions)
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
