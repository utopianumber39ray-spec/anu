/**
 * Minimal newline-delimited JSON-RPC 2.0 peer for the DSH SDK wire protocol.
 * The DSH runtime writes one JSON frame per line on stdout; a StringDecoder
 * keeps UTF-8 sequences intact when a multi-byte character is split across
 * chunks. All pending work is cancellable through AbortSignal and bounded by
 * explicit timeouts.
 */

import { StringDecoder } from 'node:string_decoder'
import type { Readable, Writable } from 'node:stream'

export class DshProtocolError extends Error {
  override readonly name = 'DshProtocolError'
}

export class DshTimeoutError extends Error {
  override readonly name = 'DshTimeoutError'
}

export class DshTransportError extends Error {
  override readonly name = 'DshTransportError'
}

export class DshAbortError extends Error {
  override readonly name = 'AbortError'

  constructor(message = 'ANU DSH operation was aborted') {
    super(message)
  }
}

/** Bound one framed message, not the whole stream (tool output is bounded upstream). */
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Incremental UTF-8 line framer. Partial trailing data is never emitted. */
export class Utf8LineDecoder {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''

  constructor(private readonly maxLineBytes: number = DEFAULT_MAX_LINE_BYTES) {}

  push(chunk: Buffer): string[] {
    this.buffer += this.decoder.write(chunk)
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBytes) {
      this.buffer = ''
      throw new DshProtocolError(`DSH JSON-RPC frame exceeded ${this.maxLineBytes} bytes`)
    }
    const lines: string[] = []
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      lines.push(this.buffer.slice(0, newline))
      this.buffer = this.buffer.slice(newline + 1)
      newline = this.buffer.indexOf('\n')
    }
    return lines
  }

  /** Flush the decoder at EOF; an unterminated tail is not a protocol frame. */
  finish(): string | undefined {
    const tail = this.buffer + this.decoder.end()
    this.buffer = ''
    return tail.length > 0 ? tail : undefined
  }
}

export type RpcId = string | number

export interface JsonRpcNotification {
  readonly method: string
  readonly params: Record<string, unknown>
}

export interface JsonRpcRequestOptions {
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly signal: AbortSignal | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  onAbort: (() => void) | undefined
}

export interface JsonRpcPeerOptions {
  readonly input: Readable
  readonly output: Writable
  readonly onNotification?: (notification: JsonRpcNotification) => void
  /** Runtime-to-host requests (approval/request, user-question/ask, ...). */
  readonly onRequest?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown
  readonly onClose?: (error: Error | undefined) => void
  readonly onMalformed?: () => void
  readonly maxLineBytes?: number
}

/**
 * One stdio connection. Requests from this side carry numeric ids; frames with
 * `method` and `id` are server requests and are answered by `onRequest`.
 */
export class JsonRpcPeer {
  private readonly decoder: Utf8LineDecoder
  private readonly pending = new Map<RpcId, PendingRequest>()
  private nextId = 1
  private started = false
  private closed = false

  constructor(private readonly options: JsonRpcPeerOptions) {
    this.decoder = new Utf8LineDecoder(options.maxLineBytes)
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.options.input.on('data', this.onData)
    this.options.input.once('end', this.onEnd)
    this.options.input.once('error', this.onStreamError)
  }

  request(method: string, params: object | undefined, options: JsonRpcRequestOptions): Promise<unknown> {
    if (this.closed) return Promise.reject(new DshTransportError('DSH JSON-RPC connection is closed'))
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve,
        reject,
        signal: options.signal,
        timer: undefined,
        onAbort: undefined,
      }
      this.pending.set(id, pending)
      if (options.signal?.aborted === true) {
        this.failPending(id, new DshAbortError())
        return
      }
      if (options.signal !== undefined) {
        const onAbort = (): void => { this.failPending(id, new DshAbortError()) }
        pending.onAbort = onAbort
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      pending.timer = setTimeout(() => {
        this.failPending(id, new DshTimeoutError(`${method} timed out after ${options.timeoutMs}ms`))
      }, options.timeoutMs)
      try {
        this.write({ jsonrpc: '2.0', id, method, params: params ?? {} })
      } catch (error) {
        this.failPending(id, error instanceof Error ? error : new DshTransportError(String(error)))
      }
    })
  }

  notify(method: string, params: object): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  /** Stop reading and fail every outstanding request. Idempotent. */
  close(error?: Error): void {
    if (this.closed) return
    this.closed = true
    if (this.started) {
      this.options.input.off('data', this.onData)
      this.options.input.off('end', this.onEnd)
      this.options.input.off('error', this.onStreamError)
    }
    const failure = error ?? new DshTransportError('DSH JSON-RPC connection closed')
    for (const id of [...this.pending.keys()]) this.failPending(id, failure)
    this.options.onClose?.(error)
  }

  private readonly onData = (chunk: Buffer): void => {
    if (this.closed) return
    let lines: string[]
    try {
      lines = this.decoder.push(chunk)
    } catch (error) {
      this.close(error instanceof Error ? error : new DshProtocolError(String(error)))
      return
    }
    for (const line of lines) this.handleLine(line)
  }

  private readonly onEnd = (): void => {
    this.close(new DshTransportError('DSH runtime closed stdout'))
  }

  private readonly onStreamError = (error: Error): void => {
    this.close(new DshTransportError(`DSH runtime stdout failed: ${error.message}`))
  }

  private handleLine(line: string): void {
    if (line.trim().length === 0) return
    let frame: unknown
    try {
      frame = JSON.parse(line) as unknown
    } catch {
      this.options.onMalformed?.()
      return
    }
    if (!isRecord(frame) || frame.jsonrpc !== '2.0') {
      this.options.onMalformed?.()
      return
    }
    const hasId = typeof frame.id === 'string' || typeof frame.id === 'number'
    const method = typeof frame.method === 'string' ? frame.method : undefined
    const params = isRecord(frame.params) ? frame.params : {}

    if (hasId && method !== undefined) {
      void this.answerServerRequest(frame.id as RpcId, method, params)
      return
    }
    if (hasId) {
      const pending = this.pending.get(frame.id as RpcId)
      if (pending === undefined) return
      if ('error' in frame) {
        const error = isRecord(frame.error) ? frame.error : {}
        const code = typeof error.code === 'number' ? error.code : -32603
        const message = typeof error.message === 'string' ? error.message : 'DSH JSON-RPC error'
        this.failPending(frame.id as RpcId, new DshProtocolError(`${message} (${code})`))
      } else if ('result' in frame) {
        this.settlePending(frame.id as RpcId, frame.result)
      }
      return
    }
    if (method !== undefined) this.options.onNotification?.({ method, params })
  }

  private async answerServerRequest(id: RpcId, method: string, params: Record<string, unknown>): Promise<void> {
    let response: object
    try {
      const handler = this.options.onRequest
      if (handler === undefined) throw new DshProtocolError(`no request handler for ${method}`)
      const result = await handler(method, params)
      response = { jsonrpc: '2.0', id, result: result ?? null }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'request rejected'
      response = { jsonrpc: '2.0', id, error: { code: -32000, message } }
    }
    if (this.closed) return
    try {
      this.write(response)
    } catch {
      // The peer is already closing; a rejected runtime request fails closed.
    }
  }

  private write(frame: object): void {
    if (this.closed || this.options.output.writableEnded) {
      throw new DshTransportError('DSH JSON-RPC output is not writable')
    }
    this.options.output.write(`${JSON.stringify(frame)}\n`)
  }

  private settlePending(id: RpcId, value: unknown): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.cleanupPending(id, pending)
    pending.resolve(value)
  }

  private failPending(id: RpcId, error: Error): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.cleanupPending(id, pending)
    pending.reject(error)
  }

  private cleanupPending(id: RpcId, pending: PendingRequest): void {
    this.pending.delete(id)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    if (pending.onAbort !== undefined && pending.signal !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort)
    }
  }
}
