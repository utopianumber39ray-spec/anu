export interface TelegramApiErrorInit {
  method: string;
  status: number;
  errorCode: number | null;
  retryAfter: number | null;
  description: string;
}

/** A Bot API error. Never embeds the request URL, which contains the token. */
export class TelegramApiError extends Error {
  readonly method: string;
  readonly status: number;
  readonly errorCode: number | null;
  readonly retryAfter: number | null;
  readonly description: string;

  constructor(init: TelegramApiErrorInit) {
    super(`Telegram ${init.method} failed: ${init.description} (HTTP ${init.status})`);
    this.name = 'TelegramApiError';
    this.method = init.method;
    this.status = init.status;
    this.errorCode = init.errorCode;
    this.retryAfter = init.retryAfter;
    this.description = init.description;
  }
}

export type TelegramTransportFailure = 'timeout' | 'abort' | 'network' | 'invalid-response';

export class TelegramTransportError extends Error {
  readonly method: string;
  readonly reason: TelegramTransportFailure;

  constructor(method: string, reason: TelegramTransportFailure, cause?: unknown) {
    super(`Telegram ${method} failed: ${reason}`, cause === undefined ? undefined : { cause });
    this.name = 'TelegramTransportError';
    this.method = method;
    this.reason = reason;
  }
}

export type TelegramDownloadFailure =
  | 'limit'
  | 'invalid-path'
  | 'invalid-destination'
  | 'response'
  | 'size-mismatch';

export class TelegramDownloadError extends Error {
  readonly reason: TelegramDownloadFailure;

  constructor(reason: TelegramDownloadFailure, detail: string) {
    super(`Telegram download failed (${reason}): ${detail}`);
    this.name = 'TelegramDownloadError';
    this.reason = reason;
  }
}

export type TelegramUploadFailure = 'limit' | 'invalid-path' | 'read-failed';

export class TelegramUploadError extends Error {
  readonly reason: TelegramUploadFailure;

  constructor(reason: TelegramUploadFailure, detail: string) {
    super(`Telegram upload failed (${reason}): ${detail}`);
    this.name = 'TelegramUploadError';
    this.reason = reason;
  }
}

export class WebhookActiveError extends Error {
  readonly code = 'WEBHOOK_ACTIVE';

  constructor() {
    super('telegram polling refused: a webhook is already active');
    this.name = 'WebhookActiveError';
  }
}
