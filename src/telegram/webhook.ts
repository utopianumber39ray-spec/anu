import type { FastifyInstance } from 'fastify';
import type { TelegramWebhookOptions } from '../contracts.js';
import { InvalidJsonError, isRecord, parseJsonLossless } from './json.js';
import { safeEqual, validateSecretToken } from './validation.js';

export const TELEGRAM_WEBHOOK_PATH = '/telegram/webhook';
export const TELEGRAM_WEBHOOK_BODY_LIMIT = 64 * 1024;

/**
 * Register a secret-protected webhook. The header is checked in `onRequest`,
 * before Fastify touches the body, and bodies are read as raw text so ids can
 * be parsed without losing 64-bit precision.
 */
export function registerTelegramWebhook(
  app: FastifyInstance,
  options: TelegramWebhookOptions,
): FastifyInstance {
  const secret = validateSecretToken(options.secretToken);
  if (typeof options.onUpdate !== 'function') {
    throw new TypeError('telegram webhook requires an onUpdate function');
  }
  const onUpdate = options.onUpdate;

  return app.register(async (instance) => {
    instance.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
      done(null, body);
    });
    instance.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => {
      done(null, body);
    });

    instance.post(
      TELEGRAM_WEBHOOK_PATH,
      {
        bodyLimit: TELEGRAM_WEBHOOK_BODY_LIMIT,
        onRequest: async (request, reply) => {
          const header = request.headers['x-telegram-bot-api-secret-token'];
          const provided = Array.isArray(header) ? header[0] : header;
          if (typeof provided !== 'string' || !safeEqual(provided, secret)) {
            return reply.code(401).send({ ok: false, error: 'unauthorized' });
          }
          return undefined;
        },
      },
      async (request, reply) => {
        const raw = request.body;
        if (typeof raw !== 'string' || raw.length === 0) {
          return reply.code(400).send({ ok: false, error: 'invalid-json' });
        }
        let update: unknown;
        try {
          update = parseJsonLossless(raw);
        } catch (error) {
          if (!(error instanceof InvalidJsonError)) throw error;
          return reply.code(400).send({ ok: false, error: 'invalid-json' });
        }
        if (!isRecord(update)) {
          return reply.code(400).send({ ok: false, error: 'invalid-update' });
        }

        let result: { duplicate: boolean };
        try {
          result = await onUpdate(update);
        } catch {
          // The root owns persistence; any failure here is a storage failure.
          return reply.code(503).send({ ok: false, error: 'storage-unavailable' });
        }
        if (!isRecord(result) || typeof result['duplicate'] !== 'boolean') {
          return reply.code(503).send({ ok: false, error: 'storage-unavailable' });
        }
        // Never wait for the agent here: acknowledgement is independent of Hermes.
        return reply.code(200).send({ ok: true, duplicate: result['duplicate'] });
      },
    );
  });
}
