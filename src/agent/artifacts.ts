/**
 * Collect only files the current DSH run created in the user's workspace.
 * Incoming attachments are inputs, never outputs; symlinks and paths outside
 * the workspace are never followed or returned.
 */

import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { AgentArtifact } from '../contracts.js'
import { DshProtocolError } from './protocol.js'

export interface CollectArtifactsOptions {
  readonly workspace: string
  readonly startedAtMs: number
  readonly attachmentPaths: readonly string[]
  readonly maxFiles?: number
  readonly maxBytesPerFile?: number
  readonly maxTotalBytes?: number
}

const DEFAULT_MAX_FILES = 20
const DEFAULT_MAX_BYTES_PER_FILE = 10 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function mimeTypeOf(name: string): string {
  const dot = name.lastIndexOf('.')
  const extension = dot < 0 ? '' : name.slice(dot).toLowerCase()
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream'
}

/** Reject a symlinked or non-directory workspace root outright. */
export function assertPlainWorkspace(workspace: string): string {
  if (!isAbsolute(workspace)) throw new DshProtocolError(`workspace must be absolute: ${workspace}`)
  const root = resolve(workspace)
  const stat = lstatSync(root)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new DshProtocolError('workspace must be a real directory, not a symlink')
  }
  if (realpathSync(root) !== root) {
    throw new DshProtocolError('workspace realpath differs from its declared path')
  }
  return root
}

/** Snapshot newly written regular files under the workspace. */
export function collectWorkspaceArtifacts(options: CollectArtifactsOptions): AgentArtifact[] {
  const root = assertPlainWorkspace(options.workspace)
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
  const maxBytesPerFile = options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const excluded = new Set(options.attachmentPaths.filter(isAbsolute).map(path => resolve(path)))

  const found: AgentArtifact[] = []
  let total = 0
  const directories = [root]
  while (directories.length > 0) {
    const directory = directories.pop()
    if (directory === undefined) continue
    const entries = readdirSync(directory, { withFileTypes: true })
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const fullPath = join(directory, entry.name)
      const stat = lstatSync(fullPath)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        directories.push(fullPath)
        continue
      }
      if (!stat.isFile()) continue
      if (excluded.has(resolve(fullPath))) continue
      if (stat.mtimeMs < options.startedAtMs - 1000) continue
      if (stat.size > maxBytesPerFile) {
        throw new DshProtocolError(`workspace output ${entry.name} exceeds ${maxBytesPerFile} bytes`)
      }
      total += stat.size
      if (found.length >= maxFiles || total > maxTotalBytes) {
        throw new DshProtocolError('workspace output limit exceeded (file count or total bytes)')
      }
      found.push({
        name: relative(root, fullPath).split('\\').join('/'),
        path: fullPath,
        mimeType: mimeTypeOf(entry.name),
        sizeBytes: stat.size,
      })
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

/** True when a stored attachment is usable as an inline image block. */
export function inlineImageMime(mimeType: string | null): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | undefined {
  if (mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp' || mimeType === 'image/gif') {
    return mimeType
  }
  return undefined
}

/** Confirm an attachment path is a plain file inside the workspace. */
export function attachmentInsideWorkspace(workspace: string, path: string): boolean {
  if (!isAbsolute(path)) return false
  const root = resolve(workspace)
  const target = resolve(path)
  if (target !== root && !target.startsWith(`${root}/`)) return false
  try {
    const stat = lstatSync(target)
    return stat.isFile() && !stat.isSymbolicLink() && realpathSync(target) === target
  } catch {
    return false
  }
}

/** Expose size checks without importing fs twice in callers. */
export function fileSize(path: string): number {
  return statSync(path).size
}
