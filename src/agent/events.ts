/**
 * Translation of DSH `session.event` / `session.status` notifications into one
 * run's final answer. Text comes from committed `assistant/message` events;
 * `turn/end` supplies the terminal reason and is not treated as an answer.
 */

import { DshAbortError, DshProtocolError, DshTimeoutError, isRecord, type JsonRpcNotification } from './protocol.js'

export interface RunCollectorOptions {
  readonly sessionId: string
  readonly messageId: string
  readonly onMalformed?: (error: Error) => void
}

interface IdleWaiter {
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

/** Durable inbox receipt emitted when the queued user message is spliced. */
export function isInboxReceipt(event: unknown, messageId: string): boolean {
  if (!isRecord(event) || event.type !== 'agent/inbox/spliced' || !isRecord(event.data)) return false
  const inserted = event.data.inserted
  return Array.isArray(inserted) && inserted.some(message => isRecord(message) && message.id === messageId)
}

function textOfAssistantEvent(event: Record<string, unknown>, onMalformed: (error: Error) => void): string {
  const data = isRecord(event.data) ? event.data : undefined
  const message = data === undefined ? undefined : data.message
  const content = isRecord(message) ? message.content : undefined
  if (!Array.isArray(content)) {
    onMalformed(new DshProtocolError('assistant/message event carried no content blocks'))
    return ''
  }
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text') continue
    if (typeof block.text !== 'string') {
      onMalformed(new DshProtocolError('assistant/message text block was not a string'))
      continue
    }
    parts.push(block.text)
  }
  return parts.join('')
}

/** Collects only the notifications belonging to one fresh DSH session. */
export class RunCollector {
  private seenReceipt = false
  private idleReached = false
  private readonly waiters: IdleWaiter[] = []
  private finalText = ''
  private terminalReason: string | undefined
  private malformedFrames = 0

  constructor(private readonly options: RunCollectorOptions) {}

  get text(): string {
    return this.finalText
  }

  get malformed(): number {
    return this.malformedFrames
  }

  private noteMalformed(error: Error): void {
    this.malformedFrames++
    this.options.onMalformed?.(error)
  }

  get finishReason(): string | undefined {
    return this.terminalReason
  }

  /** Returns false when the frame is unrelated or precedes the prompt receipt. */
  record(notification: JsonRpcNotification): boolean {
    const params = notification.params
    if (params.sessionId !== this.options.sessionId) return false

    if (notification.method === 'session.event') {
      const event = params.event
      if (!isRecord(event)) {
        this.noteMalformed(new DshProtocolError('session.event carried no event envelope'))
        return false
      }
      if (!this.seenReceipt) {
        if (!isInboxReceipt(event, this.options.messageId)) return false
        this.seenReceipt = true
      }
      if (event.type === 'assistant/message') {
        this.finalText = textOfAssistantEvent(event, error => this.noteMalformed(error))
      } else if (event.type === 'turn/end') {
        const data = isRecord(event.data) ? event.data : undefined
        const reason = data === undefined ? undefined : data.reason
        this.terminalReason = isRecord(reason) && typeof reason.kind === 'string' ? reason.kind : 'unknown'
      }
      return true
    }

    if (notification.method === 'session.status' && this.seenReceipt && params.status === 'idle') {
      this.idleReached = true
      for (const waiter of this.waiters.splice(0)) waiter.resolve()
      return true
    }
    return false
  }

  /** Wait until the session reports idle after the prompt receipt. */
  waitForIdle(options: { timeoutMs: number; signal?: AbortSignal }): Promise<void> {
    if (this.idleReached) return Promise.resolve()
    if (options.signal?.aborted === true) return Promise.reject(new DshAbortError())
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        if (timer !== undefined) clearTimeout(timer)
        if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort)
      }
      const waiter: IdleWaiter = {
        resolve: () => { cleanup(); resolve() },
        reject: (error: Error) => { cleanup(); reject(error) },
      }
      const onAbort = (): void => {
        cleanup()
        reject(new DshAbortError())
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new DshTimeoutError(`DSH turn did not reach idle within ${options.timeoutMs}ms`))
      }, options.timeoutMs)
      this.waiters.push(waiter)
      if (options.signal !== undefined) options.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Fail all pending waits when the transport dies. */
  fail(error: Error): void {
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }
}
