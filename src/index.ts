import { mkdirSync } from 'node:fs';
import { createApplication, type Application } from './app.js';
import { HermesRouter } from './agent/router.js';
import { loadAppConfig } from './config.js';
import { Store } from './store.js';
import { TelegramClient, TelegramPoller } from './telegram/index.js';

async function main(): Promise<void> {
  const config = loadAppConfig();
  mkdirSync(config.workspaceRoot, { recursive: true });
  mkdirSync(config.hermesHomeRoot, { recursive: true });
  const runtime = new HermesRouter({
    hermesHomeRoot: config.hermesHomeRoot,
    hermesBin: config.hermesBin,
    timeoutMs: config.hermesTimeoutMs,
    skillsDir: resolveSkills(),
  });
  const store = new Store(config.dbPath);
  const telegram = new TelegramClient({ token: config.telegramToken });
  let application: Application | undefined;
  let poller: TelegramPoller | undefined;
  try {
    application = createApplication({
      store,
      runtime,
      telegram,
      workspaceRoot: config.workspaceRoot,
      ...config.telegramMode === 'webhook' ? { webhookSecret: config.telegramWebhookSecret } : {},
      registerWebhook: config.telegramMode === 'webhook',
      startWorker: false,
      sponsor: config.sponsor,
    });
    await application.app.listen({ host: config.host, port: config.port });
    if (config.telegramMode === 'polling') {
      poller = new TelegramPoller({ api: telegram, onUpdate: application.handleUpdate });
      await poller.start();
    }
    application.worker.start();
    console.log(`ANU listening on ${config.host}:${config.port}; Telegram mode=${config.telegramMode}; agent=hermes`);
  } catch (error) {
    await poller?.stop();
    await application?.app.close();
    throw error;
  }

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await poller?.stop();
    await application?.app.close();
  };
  process.once('SIGINT', () => { void shutdown() });
  process.once('SIGTERM', () => { void shutdown() });
}

function resolveSkills(): string {
  return new URL('../skills/', import.meta.url).pathname;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
