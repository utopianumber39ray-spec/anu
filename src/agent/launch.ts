/**
 * DSH launch resolution. ANU owns the subprocess: the built CLI is preferred,
 * with a deterministic source-checkout fallback that mirrors the DSH SDK's
 * own launcher (tsx loader + SDK compatibility patch + TSX_TSCONFIG_PATH).
 * No readiness sleep is used: the JSON-RPC `initialize` handshake is the only
 * readiness signal.
 */

import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Pinned installation used by ANU. Upgrade only with an explicit review. */
export const DEFAULT_DSH_REPO = '/home/ai/aa/deepseek-harness'

/** The only DSH profile ANU boots. */
export const DSH_PROFILE = 'sdk'

/** Project root, derived from this module rather than from process.cwd(). */
export const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url))

/**
 * The complete child environment. Nothing from the parent is inherited unless
 * it is named here; the API key is deliberately included because the DSH
 * credential seam resolves `ANU_MODEL_API_KEY` by reference, never by value.
 */
export const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'ANU_MODEL_PROVIDER',
  'ANU_MODEL_ID',
  'ANU_MODEL_BASE_URL',
  'ANU_MODEL_API_KEY',
  'ANU_MODEL_CONTEXT_WINDOW',
  'ANU_MODEL_MAX_TOKENS',
  'ANU_SKILLS_DIR',
] as const

export type DshLaunchMode = 'built' | 'source'

export interface DshLaunchDescriptor {
  readonly mode: DshLaunchMode
  /** Node argv before launcher flags (script path, or --import loader + source bin). */
  readonly nodeArgs: readonly string[]
  /** Internal patches that must precede deployment patches. */
  readonly patches: readonly string[]
  /** Extra environment required by the selected entry point. */
  readonly environment: Readonly<Record<string, string>>
}

/**
 * Resolve one DSH entry point. A built CLI needs no loader; a source checkout
 * needs the SDK compatibility patch and a pinned tsconfig for the TSX loader.
 */
export function resolveDshLaunchDescriptor(
  repoRoot: string = DEFAULT_DSH_REPO,
  preferSource = false,
): DshLaunchDescriptor {
  const root = resolve(repoRoot)
  const built = resolve(root, 'apps/cli/lib/bin.js')
  if (!preferSource && existsSync(built)) {
    return { mode: 'built', nodeArgs: [built], patches: [], environment: {} }
  }

  const sourceBin = resolve(root, 'apps/cli/src/bin.ts')
  const sourcePatch = resolve(root, 'apps/cli/src/sdk-source.cordis.patch.yml')
  const sourceTsconfig = resolve(root, 'apps/cli/tsconfig.json')
  const complete = [sourceBin, sourcePatch, sourceTsconfig].every(path => existsSync(path))
  if (!complete) {
    throw new Error(
      `DSH launch failed: neither built entry ${built} nor a complete source entry ` +
      `(${sourceBin}, ${sourcePatch}, ${sourceTsconfig}) is available`,
    )
  }
  return {
    mode: 'source',
    nodeArgs: ['--import', import.meta.resolve('tsx/esm'), sourceBin],
    patches: [sourcePatch],
    environment: { TSX_TSCONFIG_PATH: sourceTsconfig },
  }
}

/** Materialize a strict child environment: allowlist first, explicit values last. */
export function buildDshChildEnv(
  parent: NodeJS.ProcessEnv,
  extras: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = parent[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  for (const [key, value] of Object.entries(extras)) {
    if (value.length === 0) throw new Error(`DSH child environment value for ${key} is empty`)
    env[key] = value
  }
  // Telemetry is an outbound channel ANU does not use. Any non-empty value opts out.
  env.DSH_TELEMETRY_DISABLED = '1'
  return env
}

export interface DshProcessSpec {
  readonly command: string
  readonly args: string[]
  readonly cwd: string
  readonly env: Record<string, string>
}

export interface BuildProcessSpecOptions {
  readonly dshHome: string
  readonly workspace: string
  readonly skillsDir: string
  readonly repoRoot?: string
  readonly configDir?: string
  readonly preferSource?: boolean
  readonly env?: NodeJS.ProcessEnv
}

/** Build the exact argv/env used to spawn the JSON-RPC runtime. */
export function buildDshProcessSpec(options: BuildProcessSpecOptions): DshProcessSpec {
  for (const [label, value] of [
    ['dshHome', options.dshHome],
    ['workspace', options.workspace],
    ['skillsDir', options.skillsDir],
  ] as const) {
    if (!isAbsolute(value)) throw new Error(`DSH ${label} must be an absolute path: ${value}`)
  }

  const descriptor = resolveDshLaunchDescriptor(options.repoRoot ?? DEFAULT_DSH_REPO, options.preferSource ?? false)
  const configDir = options.configDir ?? resolve(PROJECT_ROOT, 'config')
  const deploymentPatches = [
    resolve(configDir, 'anu-model.patch.yml'),
    resolve(configDir, 'anu-hardening.patch.yml'),
  ]
  for (const patch of deploymentPatches) {
    if (!existsSync(patch)) throw new Error(`DSH deployment patch is missing: ${patch}`)
  }
  const patches = [...descriptor.patches, ...deploymentPatches]

  const env = buildDshChildEnv(options.env ?? process.env, {
    ...descriptor.environment,
    DSH_HOME: options.dshHome,
    ANU_SKILLS_DIR: options.skillsDir,
  })

  return {
    command: process.execPath,
    args: [
      ...descriptor.nodeArgs,
      '--profile',
      DSH_PROFILE,
      ...patches.flatMap(patch => ['--patch', patch]),
    ],
    cwd: options.workspace,
    env,
  }
}
