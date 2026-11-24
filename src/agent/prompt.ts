/**
 * Build one SDK prompt from ANU-owned history and attachments. DSH's SDK wire
 * has no separate history field, so bounded history is sent as explicit text
 * before the current message. Inline raster attachments become encoded image
 * blocks; other attachments are referenced by name only so the model can read
 * them with the workspace-scoped file tools.
 */

import { readFileSync } from 'node:fs'
import type { AgentRunRequest, HistoryMessage } from '../contracts.js'
import { attachmentInsideWorkspace, fileSize, inlineImageMime } from './artifacts.js'

export type PromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; readonly name?: string }

const MAX_HISTORY_MESSAGES = 20
const MAX_HISTORY_CHARS = 24_000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_IMAGES = 4

function formatHistory(history: readonly HistoryMessage[]): string {
  const selected = history.slice(-MAX_HISTORY_MESSAGES)
  const lines: string[] = []
  let used = 0
  for (const message of selected) {
    const line = `${message.role === 'user' ? 'المستخدم' : 'أنو'}: ${message.content}`
    if (used + line.length > MAX_HISTORY_CHARS) break
    lines.push(line)
    used += line.length
  }
  return lines.join('\n')
}

export interface PromptBuildResult {
  readonly blocks: PromptBlock[]
  readonly attachmentPaths: string[]
}

/** Compose the prompt and the input paths that must never be reported as outputs. */
export function buildPromptBlocks(request: AgentRunRequest): PromptBuildResult {
  const blocks: PromptBlock[] = []
  const history = formatHistory(request.history)
  const sections = [
    history.length > 0 ? `سجل المحادثة السابق (للسياق فقط):\n${history}` : '',
    `رسالة المستخدم الحالية:\n${request.text}`,
  ].filter(section => section.length > 0)
  blocks.push({ type: 'text', text: sections.join('\n\n') })

  const attachmentPaths: string[] = []
  let images = 0
  const notes: string[] = []
  for (const attachment of request.attachments) {
    if (attachment.localPath === null) {
      notes.push(`مرفق غير متاح: ${attachment.fileName ?? attachment.fileId}`)
      continue
    }
    attachmentPaths.push(attachment.localPath)
    if (!attachmentInsideWorkspace(request.workspace, attachment.localPath)) {
      notes.push(`مرفق خارج مساحة العمل: ${attachment.fileName ?? attachment.fileId}`)
      continue
    }
    const mime = inlineImageMime(attachment.mimeType)
    if (mime !== undefined && images < MAX_IMAGES) {
      try {
        if (fileSize(attachment.localPath) > MAX_IMAGE_BYTES) {
          notes.push(`صورة كبيرة جداً: ${attachment.fileName ?? attachment.fileId}`)
          continue
        }
        blocks.push({
          type: 'image',
          data: readFileSync(attachment.localPath).toString('base64'),
          mimeType: mime,
          ...attachment.fileName === null ? {} : { name: attachment.fileName },
        })
        images++
        continue
      } catch {
        notes.push(`تعذّر قراءة الصورة: ${attachment.fileName ?? attachment.fileId}`)
        continue
      }
    }
    notes.push(`مرفق في مساحة العمل: ${attachment.fileName ?? attachment.fileId} (المسار: ${attachment.localPath})`)
  }
  if (notes.length > 0) blocks.push({ type: 'text', text: `ملاحظات المرفقات:\n${notes.join('\n')}` })
  return { blocks, attachmentPaths }
}
