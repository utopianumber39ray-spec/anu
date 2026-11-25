/** Prompt-free Hermes smoke check: executable version + profile context. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HermesRuntime } from '../src/agent/hermes.js'

const bin = process.env.ANU_HERMES_BIN ?? '/home/ai/.local/bin/hermes'
const version = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 30_000 })
if (version.status !== 0) throw new Error(`Hermes version check failed: ${version.stderr.trim() || version.error?.message || 'unknown'}`)
console.log(`Hermes smoke: executable OK (${version.stdout.trim()})`)

const root = mkdtempSync(join(tmpdir(), 'anu-hermes-smoke-'))
try {
  const workspace = join(root, 'workspace')
  const hermesHome = join(root, 'home')
  const skillsDir = join(root, 'skills')
  mkdirSync(workspace, { recursive: true })
  const runtime = new HermesRuntime({
    workspace, hermesHome, skillsDir,
    model: 'smoke-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'smoke-only',
  })
  assertContext(readFileSync(join(hermesHome, 'SOUL.md'), 'utf8'))
  assertContext(readFileSync(join(hermesHome, 'AGENTS.md'), 'utf8'))
  await runtime.close()
  console.log('Hermes smoke: per-user context files OK')
  console.log('ANU_HERMES_SMOKE_OK')
} finally {
  rmSync(root, { recursive: true, force: true })
}

function assertContext(text: string): void {
  if (!text.includes('أنو') && !text.includes('workspace')) throw new Error('Hermes context file is empty or wrong')
}
