/** ANU's DSH-only agent boundary. */

export { createDshRuntime, modelRouteFromEnv, terminateDshChild } from './runtime.js'
export { DshRuntimeRouter } from './router.js'
export type { DshRuntimeRouterOptions } from './router.js'
export type { DshRuntime, DshRuntimeOptions, DshSpawnFactory, ChildProcessLike } from './runtime.js'
export {
  DEFAULT_DSH_REPO,
  DSH_PROFILE,
  PROJECT_ROOT,
  CHILD_ENV_ALLOWLIST,
  buildDshChildEnv,
  buildDshProcessSpec,
  resolveDshLaunchDescriptor,
} from './launch.js'
export type { DshLaunchDescriptor, DshProcessSpec } from './launch.js'
export { dshRequestHandler } from './approval.js'
export { RunCollector, isInboxReceipt } from './events.js'
export {
  DshAbortError,
  DshProtocolError,
  DshTimeoutError,
  DshTransportError,
  JsonRpcPeer,
  Utf8LineDecoder,
  isRecord,
} from './protocol.js'
export { collectWorkspaceArtifacts, assertPlainWorkspace } from './artifacts.js'
export { buildPromptBlocks } from './prompt.js'
