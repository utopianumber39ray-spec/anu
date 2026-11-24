import { resolve } from 'node:path';
import { DEFAULT_DSH_REPO } from './agent/launch.js';
import type { SponsorProvider } from './contracts.js';
import { StaticSponsorProvider } from './sponsor.js';
import { validateBotToken } from './telegram/validation.js';

export interface AppConfig {
  host: string;
  port: number;
  dbPath: string;
  workspaceRoot: string;
  dshHomeRoot: string;
  dshRepo: string;
  dshPreferSource: boolean;
  dshInitializeTimeoutMs: number;
  dshRunTimeoutMs: number;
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
  if (env.ANU_DSH_SOURCE !== undefined && env.ANU_DSH_SOURCE !== '0' && env.ANU_DSH_SOURCE !== '1') {
    throw new Error('ANU_DSH_SOURCE_INVALID');
  }
  const telegramWebhookSecret = String(env.TELEGRAM_WEBHOOK_SECRET ?? '').trim();
  if (telegramMode === 'webhook' && telegramWebhookSecret.length < 43) throw new Error('TELEGRAM_WEBHOOK_SECRET_REQUIRED');
  return {
    host: env.ANU_HOST ?? '127.0.0.1',
    port: integer(env.ANU_PORT, 8787, 'ANU_PORT'),
    dbPath: resolve(cwd, env.ANU_DB_PATH ?? 'data/anu.db'),
    workspaceRoot: resolve(cwd, env.ANU_WORKSPACE_ROOT ?? 'data/workspaces'),
    dshHomeRoot: resolve(cwd, env.ANU_DSH_HOME_ROOT ?? 'data/dsh-home'),
    dshRepo: resolve(cwd, env.ANU_DSH_REPO ?? DEFAULT_DSH_REPO),
    dshPreferSource: env.ANU_DSH_SOURCE === '1',
    dshInitializeTimeoutMs: integer(env.ANU_DSH_INIT_TIMEOUT_MS, 30_000, 'ANU_DSH_INIT_TIMEOUT_MS'),
    dshRunTimeoutMs: integer(env.ANU_DSH_RUN_TIMEOUT_MS, 600_000, 'ANU_DSH_RUN_TIMEOUT_MS'),
    telegramMode,
    telegramToken,
    telegramWebhookSecret,
    adText,
    adUrl,
    sponsor: new StaticSponsorProvider(adText, adUrl),
  };
}
