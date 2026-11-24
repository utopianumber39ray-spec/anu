import { createHash, timingSafeEqual } from 'node:crypto';

const SECRET_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const TOKEN_PATTERN = /^\d{1,16}:[A-Za-z0-9_-]{10,}$/;

/** Fail-closed validation: messages never include the value being checked. */
export function validateSecretToken(value: unknown): string {
  if (typeof value !== 'string' || !SECRET_PATTERN.test(value)) {
    throw new TypeError('telegram webhook secret must be 1-256 URL-safe characters');
  }
  return value;
}

export function validateBotToken(value: unknown): string {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value.trim())) {
    throw new TypeError('TELEGRAM_BOT_TOKEN has an invalid format');
  }
  return value.trim();
}

export function validateWebhookUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('TELEGRAM_WEBHOOK_URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError('TELEGRAM_WEBHOOK_URL must be an absolute https URL');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0) {
    throw new TypeError('TELEGRAM_WEBHOOK_URL must use https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new TypeError('TELEGRAM_WEBHOOK_URL must not contain credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new TypeError('TELEGRAM_WEBHOOK_URL must not contain a query or fragment');
  }
  return parsed.toString();
}

/** Length-independent constant-time comparison (hashes give fixed 32 bytes). */
export function safeEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left, 'utf8').digest();
  const b = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(a, b);
}
