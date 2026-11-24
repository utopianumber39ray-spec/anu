import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TelegramApi } from '../contracts.js';
import {
  TelegramApiError,
  TelegramDownloadError,
  TelegramTransportError,
  TelegramUploadError,
  type TelegramTransportFailure,
} from './errors.js';
import { asFiniteNumber, asString, int64String, isRecord, parseJsonLossless } from './json.js';

export const DEFAULT_TELEGRAM_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

type WebReadable = import('node:stream/web').ReadableStream<Uint8Array>;

export interface TelegramClientOptions {
  token: string;
  baseUrl?: string;
  /** Injectable for tests; no real network is used unless the default is kept. */
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxDownloadBytes?: number;
  maxUploadBytes?: number;
}

export interface TelegramFileInfo {
  filePath: string;
  fileSize: number | null;
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timer : AbortSignal.any([signal, timer]);
}

function transportFailure(method: string, outerSignal: AbortSignal | undefined, error: unknown): TelegramTransportError {
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError') return new TelegramTransportError(method, 'timeout', error);
  if (outerSignal?.aborted === true || name === 'AbortError') {
    return new TelegramTransportError(method, 'abort', error);
  }
  return new TelegramTransportError(method, 'network', error);
}

function errorCodeOf(record: Record<string, unknown> | null): number | null {
  if (record === null) return null;
  const value = record['error_code'];
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  const text = int64String(value);
  if (text === null) return null;
  const asNumber = Number(text);
  return Number.isSafeInteger(asNumber) ? asNumber : null;
}

function descriptionOf(record: Record<string, unknown> | null): string | null {
  if (record === null) return null;
  const value = asString(record['description']);
  return value === null ? null : value.trim();
}

function secondsOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function retryAfterOf(record: Record<string, unknown> | null, headers: Headers): number | null {
  const parameters = record === null ? null : isRecord(record['parameters']) ? record['parameters'] : null;
  const fromBody = secondsOf(parameters?.['retry_after'] ?? record?.['retry_after']);
  if (fromBody !== null) return fromBody;
  return secondsOf(headers.get('retry-after'));
}

function apiError(
  method: string,
  status: number,
  record: Record<string, unknown> | null,
  headers: Headers,
  fallback: string,
): TelegramApiError {
  return new TelegramApiError({
    method,
    status,
    errorCode: errorCodeOf(record),
    retryAfter: retryAfterOf(record, headers),
    description: descriptionOf(record) ?? fallback,
  });
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/**
 * Only `sendDocument` with an absolute path is treated as an upload.
 * File ids and every other method stay on the JSON path.
 */
function isAbsoluteDocumentPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && isAbsolute(value);
}

async function validateUploadPath(filePath: string): Promise<{ absolute: string; size: number }> {
  if (filePath.includes('\u0000') || filePath.includes('\\')) {
    throw new TelegramUploadError('invalid-path', 'document path is not safe');
  }
  if (filePath.split(sep).some((part) => part === '..' || part === '.')) {
    throw new TelegramUploadError('invalid-path', 'document path must not contain traversal segments');
  }
  const absolute = resolve(filePath);
  const stat = await lstat(absolute).catch(() => null);
  if (stat === null || !stat.isFile()) {
    throw new TelegramUploadError('invalid-path', 'document must be an existing regular file');
  }
  return { absolute, size: stat.size };
}

async function readBoundedUpload(
  filePath: string,
  maxBytes: number,
): Promise<{ data: Buffer; name: string; size: number }> {
  const { absolute, size } = await validateUploadPath(filePath);
  if (size > maxBytes) {
    throw new TelegramUploadError('limit', `document exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of createReadStream(absolute)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      throw new TelegramUploadError('limit', `document exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  if (total !== size) {
    throw new TelegramUploadError('read-failed', 'document size changed while reading');
  }
  return { data: Buffer.concat(chunks, total), name: basename(absolute), size: total };
}

async function buildDocumentForm(payload: Record<string, unknown>, maxBytes: number): Promise<FormData> {
  const document = payload['document'];
  if (!isAbsoluteDocumentPath(document)) throw new TelegramUploadError('invalid-path', 'document path is missing');
  const file = await readBoundedUpload(document, maxBytes);
  const form = new FormData();
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'document' || value === undefined || value === null) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      form.append(key, String(value));
    } else {
      form.append(key, JSON.stringify(value));
    }
  }
  const mime = MIME_BY_EXTENSION[extname(file.name).toLowerCase()] ?? 'application/octet-stream';
  const bytes = new Uint8Array(file.data.byteLength);
  bytes.set(file.data);
  form.append('document', new Blob([bytes], { type: mime }), file.name);
  return form;
}

/** Reject absolute paths, traversal, encoded traversal, backslashes and controls. */
export function validateTelegramFilePath(filePath: string): string {
  if (
    typeof filePath !== 'string' ||
    filePath.length === 0 ||
    filePath.includes('\u0000') ||
    filePath.includes('\\') ||
    filePath.includes('%') ||
    /[^\u0020-\u007e]/.test(filePath) ||
    filePath.startsWith('/') ||
    /^[A-Za-z]:/.test(filePath)
  ) {
    throw new TelegramDownloadError('invalid-path', 'getFile returned an unsafe file_path');
  }
  const parts = filePath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new TelegramDownloadError('invalid-path', 'getFile returned an unsafe file_path');
  }
  return parts.join('/');
}

export async function validateDownloadDestination(destination: string): Promise<string> {
  if (
    typeof destination !== 'string' ||
    destination.length === 0 ||
    destination.includes('\u0000') ||
    destination.includes('\\')
  ) {
    throw new TelegramDownloadError('invalid-destination', 'destination is not a safe path');
  }
  if (destination.split('/').some((part) => part === '..' || part === '.')) {
    throw new TelegramDownloadError('invalid-destination', 'destination must not contain traversal segments');
  }
  const absolute = resolve(destination);
  if (absolute === dirname(absolute)) {
    throw new TelegramDownloadError('invalid-destination', 'destination must name a file');
  }
  const existing = await lstat(absolute).catch(() => null);
  if (existing !== null && (existing.isDirectory() || existing.isSymbolicLink())) {
    throw new TelegramDownloadError('invalid-destination', 'destination is a directory or symlink');
  }
  return absolute;
}

export class TelegramClient implements TelegramApi {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly maxDownloadBytes: number;
  private readonly maxUploadBytes: number;

  constructor(options: TelegramClientOptions) {
    if (typeof options?.token !== 'string' || options.token.length === 0) {
      throw new TypeError('TelegramClient requires a bot token');
    }
    this.token = options.token;
    const base = options.baseUrl ?? 'https://api.telegram.org';
    this.baseUrl = base.replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TELEGRAM_TIMEOUT_MS;
    this.maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    this.maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new TypeError('timeoutMs must be positive');
    }
    if (!Number.isSafeInteger(this.maxDownloadBytes) || this.maxDownloadBytes <= 0) {
      throw new TypeError('maxDownloadBytes must be a positive integer');
    }
    if (!Number.isSafeInteger(this.maxUploadBytes) || this.maxUploadBytes <= 0) {
      throw new TypeError('maxUploadBytes must be a positive integer');
    }
  }

  async call<T = unknown>(
    method: string,
    payload: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    if (typeof method !== 'string' || !/^[a-zA-Z]+$/.test(method)) {
      throw new TypeError('invalid Telegram method name');
    }
    const url = `${this.baseUrl}/bot${this.token}/${method}`;
    const activeSignal = withTimeout(signal, this.timeoutMs);
    const multipart = method === 'sendDocument' && isAbsoluteDocumentPath(payload['document']);
    const body: BodyInit = multipart
      ? await buildDocumentForm(payload, this.maxUploadBytes)
      : JSON.stringify(payload);
    const headers: Record<string, string> = multipart ? {} : { 'content-type': 'application/json' };
    const fetchFn = this.fetchImpl;
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers,
        body,
        signal: activeSignal,
      });
    } catch (error) {
      throw transportFailure(method, signal, error);
    }

    let raw: string;
    try {
      raw = await response.text();
    } catch (error) {
      throw transportFailure(method, signal, error);
    }
    let parsed: unknown = null;
    try {
      parsed = parseJsonLossless(raw);
    } catch {
      parsed = null;
    }
    const record = isRecord(parsed) ? parsed : null;
    if (!response.ok) {
      throw apiError(method, response.status, record, response.headers, `HTTP ${response.status}`);
    }
    if (record === null || record['ok'] !== true) {
      throw apiError(method, response.status, record, response.headers, 'invalid Bot API response');
    }
    return ('result' in record ? record['result'] : null) as T;
  }

  async getFile(fileId: string, signal?: AbortSignal): Promise<TelegramFileInfo> {
    if (typeof fileId !== 'string' || fileId.length === 0) throw new TypeError('fileId is required');
    const result = await this.call<unknown>('getFile', { file_id: fileId }, signal);
    const record = isRecord(result) ? result : null;
    const filePath = asString(record?.['file_path']);
    if (filePath === null || filePath.length === 0) {
      throw new TelegramDownloadError('invalid-path', 'getFile returned no file_path');
    }
    const safePath = validateTelegramFilePath(filePath);
    const rawSize = record?.['file_size'];
    const fileSize =
      typeof rawSize === 'number' && Number.isSafeInteger(rawSize) && rawSize >= 0 ? rawSize : null;
    return { filePath: safePath, fileSize };
  }

  async download(fileId: string, destination: string, signal?: AbortSignal): Promise<{ sizeBytes: number }> {
    const limit = this.maxDownloadBytes;
    const file = await this.getFile(fileId, signal);
    if (file.fileSize !== null && file.fileSize > limit) {
      throw new TelegramDownloadError('limit', `declared size exceeds ${limit} bytes`);
    }
    const target = await validateDownloadDestination(destination);
    const encodedPath = file.filePath.split('/').map(encodeURIComponent).join('/');
    const url = `${this.baseUrl}/file/bot${this.token}/${encodedPath}`;
    const activeSignal = withTimeout(signal, this.timeoutMs);

    const fetchFn = this.fetchImpl;
    let response: Response;
    try {
      response = await fetchFn(url, { method: 'GET', signal: activeSignal });
    } catch (error) {
      throw transportFailure('downloadFile', signal, error);
    }
    if (!response.ok) {
      let raw = '';
      try {
        raw = await response.text();
      } catch {
        raw = '';
      }
      let parsed: unknown = null;
      try {
        parsed = parseJsonLossless(raw);
      } catch {
        parsed = null;
      }
      throw apiError(
        'downloadFile',
        response.status,
        isRecord(parsed) ? parsed : null,
        response.headers,
        `HTTP ${response.status}`,
      );
    }

    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null) {
      const value = Number(declaredLength);
      if (Number.isFinite(value) && value > this.maxDownloadBytes) {
        throw new TelegramDownloadError('limit', `content-length exceeds ${this.maxDownloadBytes} bytes`);
      }
    }
    if (response.body === null) {
      throw new TelegramDownloadError('response', 'empty response body');
    }

    await mkdir(dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    let written = 0;
    const counter = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        written += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
        if (written > limit) {
          callback(new TelegramDownloadError('limit', `body exceeds ${limit} bytes`));
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadable),
        counter,
        createWriteStream(temp, { flags: 'wx' }),
        { signal: activeSignal },
      );
      if (file.fileSize !== null && written !== file.fileSize) {
        throw new TelegramDownloadError('size-mismatch', 'downloaded size differs from getFile metadata');
      }
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      if (error instanceof TelegramDownloadError || error instanceof TelegramApiError) throw error;
      throw transportFailure('downloadFile', signal, error);
    }
    return { sizeBytes: written };
  }

  sendMessage(chatId: string | number, text: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    return this.call('sendMessage', { chat_id: chatId, text, ...extra });
  }

  sendDocument(chatId: string | number, document: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    return this.call('sendDocument', { chat_id: chatId, document, ...extra });
  }

  sendPhoto(chatId: string | number, photo: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    return this.call('sendPhoto', { chat_id: chatId, photo, ...extra });
  }

  getWebhookInfo(): Promise<unknown> {
    return this.call('getWebhookInfo');
  }

  setWebhook(payload: Record<string, unknown>): Promise<unknown> {
    return this.call('setWebhook', payload);
  }

  deleteWebhook(dropPendingUpdates = false): Promise<unknown> {
    return this.call('deleteWebhook', { drop_pending_updates: dropPendingUpdates });
  }

  getUpdates(payload: Record<string, unknown>): Promise<unknown> {
    return this.call('getUpdates', payload);
  }
}
