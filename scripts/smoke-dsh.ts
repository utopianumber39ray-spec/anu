/**
 * Real, prompt-free DSH smoke check: launch the pinned runtime, perform the
 * JSON-RPC initialize handshake, then shut it down and reap the process.
 * It never reads .env itself and never sends a model prompt.
 */

import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDshRuntime,
  DEFAULT_DSH_REPO,
  PROJECT_ROOT,
  resolveDshLaunchDescriptor,
} from '../src/agent/index.js'

async function main(): Promise<void> {
  const env = process.env
  const repoRoot = env.ANU_DSH_REPO ?? DEFAULT_DSH_REPO
  const preferSource = process.argv.includes('--source')
  const descriptor = resolveDshLaunchDescriptor(repoRoot, preferSource)
  console.log(`DSH smoke: launch descriptor OK (${descriptor.mode}, profile sdk)`)

  const root = mkdtempSync(join(tmpdir(), 'anu-dsh-smoke-'))
  const dshHome = join(root, 'dsh-home')
  const workspace = join(root, 'workspace')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const runtime = createDshRuntime({
    dshHome,
    workspace,
    repoRoot,
    preferSource,
    skillsDir: env.ANU_SKILLS_DIR ?? join(PROJECT_ROOT, 'skills'),
    env,
    initializeTimeoutMs: Number(env.ANU_DSH_INIT_TIMEOUT_MS ?? 30_000),
  })

  try {
    const info = await runtime.initialize()
    console.log(`DSH smoke: initialize OK (${info.serverInfo.name} ${info.serverInfo.version})`)
  } finally {
    await runtime.close()
    console.log('DSH smoke: shutdown OK (process reaped)')
    rmSync(root, { recursive: true, force: true })
  }
  console.log('ANU_DSH_SMOKE_OK')
}

await main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`DSH smoke failed: ${message}`)
  process.exitCode = 1
})
