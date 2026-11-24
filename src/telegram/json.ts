/**
 * Strict JSON reading for Telegram updates.
 *
 * Telegram ids are 64-bit integers. `JSON.parse` silently rounds anything
 * above 2^53, so unsafe integers are kept as decimal strings here. Safe
 * integers stay numbers, which keeps the parsed shape familiar to callers.
 */

export class InvalidJsonError extends Error {
  constructor() {
    super('invalid JSON');
    this.name = 'InvalidJsonError';
  }
}

export type JsonValue = null | boolean | string | number | JsonValue[] | { [key: string]: JsonValue };

const MAX_DEPTH = 64;

export function parseJsonLossless(text: string): JsonValue {
  if (typeof text !== 'string') throw new InvalidJsonError();
  let i = 0;
  const length = text.length;

  function fail(): never {
    throw new InvalidJsonError();
  }

  function skipWhitespace(): void {
    while (i < length) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') i++;
      else break;
    }
  }

  function parseString(): string {
    if (text[i] !== '"') fail();
    const start = i;
    i++;
    let escaped = false;
    while (i < length) {
      const c = text[i];
      if (c === undefined) fail();
      if (escaped) {
        escaped = false;
        i++;
        continue;
      }
      if (c === '\\') {
        escaped = true;
        i++;
        continue;
      }
      if (c === '"') {
        i++;
        try {
          return JSON.parse(text.slice(start, i)) as string;
        } catch {
          fail();
        }
      }
      if (c === '\n' || c === '\r' || c === '\u0000') fail();
      i++;
    }
    fail();
  }

  function parseNumber(): number | string {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (match === null) fail();
    const raw = match[0];
    if (raw === undefined) fail();
    i += raw.length;
    if (raw.includes('.') || raw.includes('e') || raw.includes('E')) {
      const value = Number(raw);
      if (!Number.isFinite(value)) fail();
      return value;
    }
    const exact = BigInt(raw);
    if (exact >= BigInt(Number.MIN_SAFE_INTEGER) && exact <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(raw);
    }
    return exact.toString();
  }

  function parseArray(depth: number): JsonValue[] {
    i++; // [
    const result: JsonValue[] = [];
    skipWhitespace();
    if (text[i] === ']') {
      i++;
      return result;
    }
    for (;;) {
      result.push(parseValue(depth + 1));
      skipWhitespace();
      const c = text[i];
      if (c === ',') {
        i++;
        skipWhitespace();
        continue;
      }
      if (c === ']') {
        i++;
        return result;
      }
      fail();
    }
  }

  function parseObject(depth: number): { [key: string]: JsonValue } {
    i++; // {
    const result: { [key: string]: JsonValue } = {};
    skipWhitespace();
    if (text[i] === '}') {
      i++;
      return result;
    }
    for (;;) {
      skipWhitespace();
      const key = parseString();
      skipWhitespace();
      if (text[i] !== ':') fail();
      i++;
      // defineProperty avoids __proto__ setter side effects on a plain object.
      Object.defineProperty(result, key, {
        value: parseValue(depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      skipWhitespace();
      const c = text[i];
      if (c === ',') {
        i++;
        continue;
      }
      if (c === '}') {
        i++;
        return result;
      }
      fail();
    }
  }

  function parseValue(depth: number): JsonValue {
    if (depth > MAX_DEPTH) fail();
    skipWhitespace();
    const c = text[i];
    if (c === undefined) fail();
    if (c === '{') return parseObject(depth);
    if (c === '[') return parseArray(depth);
    if (c === '"') return parseString();
    if (c === 't' && text.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (c === 'f' && text.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (c === 'n' && text.startsWith('null', i)) {
      i += 4;
      return null;
    }
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber();
    fail();
  }

  const value = parseValue(0);
  skipWhitespace();
  if (i !== length) fail();
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

/** Accept a JSON number or decimal string and return a canonical int64 string. */
export function int64String(value: unknown): string | null {
  let raw: string;
  if (typeof value === 'string') {
    if (!/^-?\d+$/.test(value)) return null;
    raw = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return null;
    raw = String(value);
  } else {
    return null;
  }
  let parsed: bigint;
  try {
    parsed = BigInt(raw);
  } catch {
    return null;
  }
  if (parsed < INT64_MIN || parsed > INT64_MAX) return null;
  return parsed.toString();
}

export function incrementInt64(value: string): string {
  const parsed = int64String(value);
  if (parsed === null) throw new TypeError('invalid int64 value');
  const next = BigInt(parsed) + 1n;
  if (next > INT64_MAX) throw new RangeError('int64 overflow');
  return next.toString();
}
