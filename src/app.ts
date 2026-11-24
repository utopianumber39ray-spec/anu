import Fastify, { type FastifyInstance } from 'fastify';
import type { AgentRuntime, NormalizedIncomingMessage, SponsorProvider, TelegramApi } from './contracts.js';
import { StaticSponsorProvider } from './sponsor.js';
import { Store } from './store.js';
import { normalizeTelegramUpdate, readUpdateId, registerTelegramWebhook } from './telegram/index.js';
import { AnuWorker } from './worker.js';

export interface ApplicationOptions {
  store: Store;
  runtime: AgentRuntime;
  telegram: TelegramApi;
  workspaceRoot: string;
  webhookSecret?: string;
  sponsor?: SponsorProvider;
  registerWebhook?: boolean;
  startWorker?: boolean;
}

export interface Application {
  app: FastifyInstance;
  store: Store;
  worker: AnuWorker;
  handleUpdate: (update: unknown) => Promise<{ duplicate: boolean }>;
}

const START_TEXT = 'أهلاً، أنا ANU مساعدك الشخصي. أرسل طلبك أو صورة أو مستنداً وسأرد هنا. استخدم /help لرؤية الأوامر.';
const HELP_TEXT = '/new — بدء سياق جديد مع بقاء السجل محفوظاً\n/ads on — السماح برسالة إعلانية مستقلة\n/ads off — إيقاف الإعلانات\n/help — هذه المساعدة';

export function createApplication(options: ApplicationOptions): Application {
  const { store, runtime, telegram } = options;
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, trustProxy: false });
  const worker = new AnuWorker({
    store, runtime, telegram, workspaceRoot: options.workspaceRoot,
    sponsor: options.sponsor ?? new StaticSponsorProvider('', ''),
  });

  const systemDelivery = (message: NormalizedIncomingMessage, userId: string, text: string) => store.enqueueOutbox({
    userId, externalChatId: message.externalChatId, dedupeKey: `system:${message.updateId}`,
    method: 'sendMessage', payload: { chat_id: message.externalChatId, text },
  });

  const handleMessage = (message: NormalizedIncomingMessage): void => {
    const { user, conversation, created } = store.resolveUser(message);
    const command = message.text.trim().toLocaleLowerCase();
    if (command === '/start' || command.startsWith('/start ')) {
      systemDelivery(message, user.id, created ? START_TEXT : 'أهلاً بعودتك. أنا ANU، محادثتك الشخصية مستمرة هنا.');
      return;
    }
    if (command === '/help') {
      systemDelivery(message, user.id, HELP_TEXT);
      return;
    }
    if (command === '/new') {
      store.newConversation(user.id);
      systemDelivery(message, user.id, 'بدأنا سياقاً جديداً. لن تُرسل الرسائل السابقة إلى النموذج في الطلبات الجديدة.');
      return;
    }
    if (command === '/ads on') {
      store.setAdsOptIn(user.id, true);
      systemDelivery(message, user.id, 'تم السماح برسالة إعلانية مستقلة وموسومة بعد بعض الردود. لن تدخل الإعلانات في إجابات ANU. يمكنك إيقافها بـ /ads off.');
      return;
    }
    if (command === '/ads off') {
      store.setAdsOptIn(user.id, false);
      systemDelivery(message, user.id, 'تم إيقاف الإعلانات.');
      return;
    }
    if (command === '/ads') {
      systemDelivery(message, user.id, store.user(user.id)?.adsOptIn ? 'الإعلانات المستقلة مسموحة. للإيقاف: /ads off' : 'الإعلانات متوقفة. للسماح: /ads on');
      return;
    }
    if (message.text.length > 4096) {
      systemDelivery(message, user.id, 'النص أطول من الحد المدعوم. اختصره إلى 4096 حرفاً أو أقل.');
      return;
    }
    store.createInboundRun(message, user.id, conversation.id);
  };

  const handleUpdate = async (update: unknown): Promise<{ duplicate: boolean }> => {
    const updateId = readUpdateId(update);
    if (!updateId) return { duplicate: false };
    if (!store.receiveUpdate('telegram', updateId, JSON.stringify(update))) return { duplicate: true };
    const normalized = normalizeTelegramUpdate(update);
    try {
      if (normalized.kind === 'ignored') {
        store.markUpdateProcessed('telegram', updateId);
        return { duplicate: false };
      }
      if (normalized.kind === 'unsupported') {
        store.transaction(() => {
          const identity: NormalizedIncomingMessage = {
            channel: 'telegram', updateId, externalUserId: normalized.externalUserId,
            externalChatId: normalized.externalChatId, displayName: normalized.displayName,
            text: '', attachments: [],
          };
          const { user } = store.resolveUser(identity);
          store.enqueueOutbox({
            userId: user.id, externalChatId: normalized.externalChatId, dedupeKey: `unsupported:${updateId}`,
            method: 'sendMessage', payload: {
              chat_id: normalized.externalChatId,
              text: 'هذا النوع من المرفقات غير مدعوم حالياً. أرسل نصاً أو صورة أو مستنداً. الرسائل الصوتية تحتاج تفريغاً غير مهيأ بعد.',
            },
          });
          store.markUpdateProcessed('telegram', updateId);
        });
        worker.kick();
        return { duplicate: false };
      }
      store.transaction(() => {
        handleMessage(normalized.message);
        store.markUpdateProcessed('telegram', updateId);
      });
      worker.kick();
      return { duplicate: false };
    } catch (error) {
      store.releaseUpdate('telegram', updateId);
      throw error;
    }
  };

  app.get('/healthz', async () => ({ ok: true, agent: runtime.name }));
  app.get('/readyz', async () => ({ ok: true, ...store.counts() }));
  if (options.registerWebhook ?? true) {
    registerTelegramWebhook(app, { secretToken: options.webhookSecret ?? '', onUpdate: handleUpdate });
  }
  if (options.startWorker ?? false) worker.start();
  app.addHook('onClose', async () => {
    await worker.stop();
    await runtime.close();
    store.close();
  });
  return { app, store, worker, handleUpdate };
}
