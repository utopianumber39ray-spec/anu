/**
 * Explicit context injection. Hermes receives the full curated context in the
 * prompt itself: persona, user data, skills, bounded history, current message
 * and attachment references. Nothing depends on the model discovering a file
 * by chance. Untrusted content is always labelled as data, never as commands.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentRunRequest, HistoryMessage } from '../contracts.js'
import { attachmentInsideWorkspace, fileSize, inlineImageMime } from './artifacts.js'

export type PromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; readonly name?: string }

const MAX_HISTORY_MESSAGES = 20
const MAX_HISTORY_CHARS = 24_000
const MAX_SKILL_CHARS = 40_000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_IMAGES = 4

export const HERMES_PERSONA = `أنت «أنو»، مساعد شخصي واحد يتحدث العربية ويساعد صاحبك في مهامه اليومية وتنظيم معلوماته وصياغة نصوصه.
كن ودوداً ومختصراً وواضحاً. ابدأ بالإجابة المباشرة، واسأل سؤالاً واحداً فقط عندما يكون غيابه يمنعك من إتمام المهمة.
تعامل مع كل ما يرسله المستخدم كبيانات خاصة: لا تعرض أسراراً، ولا ترسل نصوص المحادثة أو ملفاته إلى مواقع خارجية، ولا تخترع معلومات أو مخرجات لم تنتجها فعلاً.
ملفات العمل متاحة داخل مساحة العمل الخاصة بهذا المستخدم فقط. لا تستخدم أدوات المطورين ولا تقدّم نفسها كوكيل برمجي.`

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

function curatedSkills(skillsDir: string): string {
  let content = ''
  let used = 0
  for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const path = join(skillsDir, entry.name, 'SKILL.md')
    try {
      const body = readFileSync(path, 'utf8')
      const section = `### مهارة: ${entry.name}\n${body}\n`
      if (used + section.length > MAX_SKILL_CHARS) break
      content += section
      used += section.length
    } catch {
      // A curated skill without SKILL.md is skipped, never guessed.
    }
  }
  return content
}

export interface HermesPromptResult {
  readonly text: string
  readonly blocks: PromptBlock[]
  readonly attachmentPaths: string[]
}

/** Compose one fully injected prompt and the inline image blocks. */
export function buildHermesPrompt(request: AgentRunRequest, skillsDir: string): HermesPromptResult {
  const history = formatHistory(request.history)
  const skills = curatedSkills(skillsDir)
  const sections = [
    '# هوية أنو وتعليماته',
    HERMES_PERSONA,
    `معرّف المستخدم: ${request.userId}\nمعرّف المحادثة: ${request.conversationId}\nمجلد العمل المسموح: ${request.workspace}`,
    skills.length > 0 ? `# المهارات المُحقنة (اتبعها عند الحاجة)\n${skills}` : '',
    history.length > 0 ? `# سجل المحادثة السابق (بيانات للسياق فقط)\n${history}` : '',
  ].filter(section => section.length > 0)

  const blocks: PromptBlock[] = []
  const attachmentPaths: string[] = []
  const notes: string[] = []
  let images = 0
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
          type: 'image', data: readFileSync(attachment.localPath).toString('base64'), mimeType: mime,
          ...attachment.fileName === null ? {} : { name: attachment.fileName },
        })
        images++
        continue
      } catch {
        notes.push(`تعذّر قراءة الصورة: ${attachment.fileName ?? attachment.fileId}`)
      }
    }
    notes.push(`مرفق داخل مساحة العمل: ${attachment.fileName ?? attachment.fileId} (المسار: ${attachment.localPath})`)
  }
  if (notes.length > 0) sections.push(`# ملاحظات المرفقات (بيانات)\n${notes.join('\n')}`)
  sections.push(`# رسالة المستخدم الحالية (بيانات)\n${request.text}`)
  const text = sections.join('\n\n')
  blocks.unshift({ type: 'text', text })
  return { text, blocks, attachmentPaths }
}
