/** ANU's Hermes-only agent boundary. */

export { HermesRuntime, HermesError } from './hermes.js'
export type { HermesRuntimeOptions, HermesSpawnFactory, ChildProcessLike, HermesRunResult } from './hermes.js'
export { HermesRouter } from './router.js'
export type { HermesRouterOptions } from './router.js'
export { buildHermesPrompt, HERMES_PERSONA } from './hermes-prompt.js'
export type { HermesPromptResult, PromptBlock } from './hermes-prompt.js'
export { enforceHermesPermission, HermesPermissionError } from './permissions.js'
export type { HermesPermissionScope } from './permissions.js'
export { collectWorkspaceArtifacts, assertPlainWorkspace } from './artifacts.js'
