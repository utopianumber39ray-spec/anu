import { TelegramClient, validateBotToken, validateSecretToken, validateWebhookUrl } from '../src/telegram/index.js';

function env(name: string): string {
  return process.env[name]?.trim() ?? '';
}

function redact(message: string, secrets: readonly string[]): string {
  let result = message;
  for (const secret of secrets) {
    if (secret.length > 0) result = result.split(secret).join('[redacted]');
  }
  return result;
}

function publicWebhookInfo(result: unknown): Record<string, unknown> {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return { raw: null };
  const record = result as Record<string, unknown>;
  return {
    hasWebhookUrl: typeof record['url'] === 'string' && record['url'].length > 0,
    pendingUpdateCount: record['pending_update_count'] ?? null,
    hasCustomCertificate: record['has_custom_certificate'] ?? null,
    ipAddress: record['ip_address'] ?? null,
    lastErrorDate: record['last_error_date'] ?? null,
    lastErrorMessage: record['last_error_message'] ?? null,
    maxConnections: record['max_connections'] ?? null,
    allowedUpdates: record['allowed_updates'] ?? null,
  };
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'info';
  if (command === '--help' || command === 'help') {
    process.stdout.write('usage: telegram-webhook <set|delete|info>\n');
    return;
  }
  if (!['set', 'delete', 'info'].includes(command)) {
    throw new TypeError('command must be one of: set, delete, info');
  }

  const token = validateBotToken(env('TELEGRAM_BOT_TOKEN'));
  const secrets: string[] = [token];
  const client = new TelegramClient({ token });

  if (command === 'set') {
    const url = validateWebhookUrl(env('TELEGRAM_WEBHOOK_URL'));
    const secret = validateSecretToken(env('TELEGRAM_WEBHOOK_SECRET'));
    secrets.push(secret, url);
    const result = await client.call('setWebhook', {
      url,
      secret_token: secret,
      allowed_updates: ['message'],
      drop_pending_updates: false,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, command, result })}\n`);
    return;
  }

  if (command === 'delete') {
    const result = await client.call('deleteWebhook', { drop_pending_updates: false });
    process.stdout.write(`${JSON.stringify({ ok: true, command, result })}\n`);
    return;
  }

  const result = await client.call('getWebhookInfo');
  process.stdout.write(`${JSON.stringify({ ok: true, command, result: publicWebhookInfo(result) })}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'unknown error';
  process.stderr.write(`telegram-webhook failed: ${redact(message, [env('TELEGRAM_BOT_TOKEN'), env('TELEGRAM_WEBHOOK_SECRET')])}\n`);
  process.exitCode = 1;
});
