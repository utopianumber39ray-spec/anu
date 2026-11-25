import { resolve } from 'node:path';
import type { SponsorProvider } from './contracts.js';
import { StaticSponsorProvider } from './sponsor.js';
import { validateBotToken } from './telegram/validation.js';

export interface AppConfig {
  host: string;
  port: number;
  dbPath: string;
  workspaceRoot: string;
  hermesHomeRoot: string;
  hermesBin: string;
  hermesTimeoutMs: number;
  telegramMode: 'webhook' | 'polling';
  telegramToken: string;
  telegramWebhookSecret: string;
  adText: string;
  adUrl: string;
  sponsor: SponsorProvider;
}

function integer(value: string | undefined, fallback: number, name: string): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name}_INVALID`);
  return parsed;
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): AppConfig {
  const telegramTokenValue = String(env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (!telegramTokenValue) throw new Error('TELEGRAM_BOT_TOKEN_REQUIRED');
  const telegramToken = validateBotToken(telegramTokenValue);
  const telegramMode = env.TELEGRAM_MODE ?? 'webhook';
  if (telegramMode !== 'webhook' && telegramMode !== 'polling') throw new Error('TELEGRAM_MODE_INVALID');
  const adText = env.ANU_AD_TEXT ?? '';
  const adUrl = env.ANU_AD_URL ?? '';
  if (adUrl && !/^https:\/\//i.test(adUrl)) throw new Error('ANU_AD_URL_MUST_USE_HTTPS');
  const telegramWebhookSecret = String(env.TELEGRAM_WEBHOOK_SECRET ?? '').trim();
  if (telegramMode === 'webhook' && telegramWebhookSecret.length < 43) throw new Error('TELEGRAM_WEBHOOK_SECRET_REQUIRED');
  return {
    host: env.ANU_HOST ?? '127.0.0.1',
    port: integer(env.ANU_PORT, 8787, 'ANU_PORT'),
    dbPath: resolve(cwd, env.ANU_DB_PATH ?? 'data/anu.db'),
    workspaceRoot: resolve(cwd, env.ANU_WORKSPACE_ROOT ?? 'data/workspaces'),
    hermesHomeRoot: resolve(cwd, env.ANU_HERMES_HOME_ROOT ?? 'data/hermes-home'),
    hermesBin: resolve(cwd, env.ANU_HERMES_BIN ?? '/home/ai/.local/bin/hermes'),
    hermesTimeoutMs: integer(env.ANU_HERMES_TIMEOUT_MS, 600_000, 'ANU_HERMES_TIMEOUT_MS'),
    telegramMode,
    telegramToken,
    telegramWebhookSecret,
    adText,
    adUrl,
    sponsor: new StaticSponsorProvider(adText, adUrl),
  };
}
