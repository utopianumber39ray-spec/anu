import type { IncomingAttachment, NormalizedIncomingMessage, NormalizedTelegramUpdate } from '../contracts.js';
import { asArray, asFiniteNumber, asString, int64String, isRecord, parseJsonLossless } from './json.js';

const NON_MESSAGE_KEYS = [
  'edited_message',
  'channel_post',
  'edited_channel_post',
  'business_message',
  'edited_business_message',
  'deleted_business_messages',
  'callback_query',
  'inline_query',
  'chosen_inline_result',
  'shipping_query',
  'pre_checkout_query',
  'poll',
  'poll_answer',
  'my_chat_member',
  'chat_member',
  'chat_join_request',
  'message_reaction',
  'message_reaction_count',
  'business_connection',
] as const;

const CALL_KEYS = ['call', 'voice_call', 'video_call'] as const;
const CALL_SERVICE_KEYS = ['voice_call_ended', 'video_call_ended'] as const;

/** Messages that carry no user text/attachment we could honestly process. */
const SERVICE_KEYS = [
  'new_chat_members',
  'left_chat_member',
  'new_chat_title',
  'new_chat_photo',
  'delete_chat_photo',
  'group_chat_created',
  'supergroup_chat_created',
  'channel_chat_created',
  'migrate_to_chat_id',
  'migrate_from_chat_id',
  'pinned_message',
  'message_auto_delete_timer_changed',
  'invoice',
  'successful_payment',
  'passport_data',
  'users_shared',
  'chat_shared',
  'write_access_allowed',
  'proximity_alert_triggered',
  'boost_added',
  'chat_background_set',
  'forum_topic_created',
  'forum_topic_closed',
  'forum_topic_reopened',
  'forum_topic_edited',
  'general_forum_topic_hidden',
  'general_forum_topic_unhidden',
  'checklist_tasks_added',
  'checklist_tasks_done',
] as const;

/** Media we do not claim to understand. STT/document understanding is not wired yet. */
const UNSUPPORTED_MEDIA_KEYS = [
  'voice',
  'audio',
  'video',
  'video_note',
  'animation',
  'sticker',
  'location',
  'contact',
  'poll',
  'dice',
  'venue',
  'game',
  'story',
  'giveaway',
  'paid_media',
] as const;

function ignored(updateId: string, reason: string): NormalizedTelegramUpdate {
  return { kind: 'ignored', updateId, reason };
}

function unsupported(
  updateId: string,
  externalUserId: string,
  externalChatId: string,
  displayName: string,
  reason: string,
): NormalizedTelegramUpdate {
  return { kind: 'unsupported', updateId, externalUserId, externalChatId, displayName, reason };
}

function presentKey(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    if (key in record && record[key] !== undefined && record[key] !== null && record[key] !== false) return key;
  }
  return null;
}

function sizeOf(record: Record<string, unknown>): number | null {
  const value = asFiniteNumber(record['file_size']);
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function displayNameOf(from: Record<string, unknown>, fallback: string): string {
  const first = asString(from['first_name'])?.trim() ?? '';
  const last = asString(from['last_name'])?.trim() ?? '';
  const full = `${first} ${last}`.trim();
  if (full.length > 0) return full.slice(0, 128);
  const username = asString(from['username'])?.trim() ?? '';
  if (username.length > 0) return username.slice(0, 128);
  return fallback;
}

function largestPhoto(raw: unknown): IncomingAttachment | null {
  let best: IncomingAttachment | null = null;
  let bestScore = -1;
  for (const item of asArray(raw)) {
    if (!isRecord(item)) continue;
    const fileId = asString(item['file_id']);
    const fileUniqueId = asString(item['file_unique_id']);
    if (fileId === null || fileId.length === 0 || fileUniqueId === null || fileUniqueId.length === 0) continue;
    const size = sizeOf(item);
    const width = asFiniteNumber(item['width']) ?? 0;
    const height = asFiniteNumber(item['height']) ?? 0;
    const score = size !== null ? size : width * height;
    if (score >= bestScore) {
      bestScore = score;
      best = {
        kind: 'photo',
        fileId,
        fileUniqueId,
        fileName: null,
        mimeType: null,
        sizeBytes: size,
      };
    }
  }
  return best;
}

function documentAttachment(raw: unknown): IncomingAttachment | null {
  if (!isRecord(raw)) return null;
  const fileId = asString(raw['file_id']);
  const fileUniqueId = asString(raw['file_unique_id']);
  if (fileId === null || fileId.length === 0 || fileUniqueId === null || fileUniqueId.length === 0) return null;
  return {
    kind: 'document',
    fileId,
    fileUniqueId,
    fileName: asString(raw['file_name']),
    mimeType: asString(raw['mime_type']),
    sizeBytes: sizeOf(raw),
  };
}

/**
 * Turn a raw update (JSON text or already-parsed object) into ANU's shape.
 * Only private text/caption/photo/document messages become `message`.
 */
export function normalizeTelegramUpdate(input: unknown): NormalizedTelegramUpdate {
  let update: unknown = input;
  if (typeof input === 'string') {
    try {
      update = parseJsonLossless(input);
    } catch {
      return ignored('0', 'invalid-json');
    }
  }
  if (!isRecord(update)) return ignored('0', 'invalid-update');

  const updateId = int64String(update['update_id']);
  if (updateId === null) return ignored('0', 'missing-or-invalid-update-id');

  const otherKey = presentKey(update, NON_MESSAGE_KEYS);
  if (otherKey !== null) return ignored(updateId, `ignored-update-type:${otherKey}`);

  const message = update['message'];
  if (!isRecord(message)) return ignored(updateId, 'no-message');

  const chat = isRecord(message['chat']) ? message['chat'] : null;
  if (chat === null) return ignored(updateId, 'missing-chat');
  const chatId = int64String(chat['id']);
  if (chatId === null) return ignored(updateId, 'invalid-chat-id');
  if (chatId.startsWith('-') || chat['type'] !== 'private') {
    return ignored(updateId, chat['type'] === 'channel' ? 'channel-chat' : 'non-private-chat');
  }

  const callKey = presentKey(message, [...CALL_KEYS, ...CALL_SERVICE_KEYS]);
  if (callKey !== null) return ignored(updateId, `calls-not-supported:${callKey}`);

  const serviceKey = presentKey(message, SERVICE_KEYS);
  if (serviceKey !== null) return ignored(updateId, `service-message:${serviceKey}`);

  const mediaKey = presentKey(message, UNSUPPORTED_MEDIA_KEYS);

  const from = isRecord(message['from']) ? message['from'] : null;
  if (from === null) return ignored(updateId, 'missing-from');
  const externalUserId = int64String(from['id']);
  if (externalUserId === null) return ignored(updateId, 'invalid-user-id');
  if (mediaKey !== null) {
    return unsupported(updateId, externalUserId, chatId, displayNameOf(from, externalUserId), `${mediaKey}-unsupported`);
  }

  const text = asString(message['text']) ?? asString(message['caption']) ?? '';
  const attachments: IncomingAttachment[] = [];
  const photo = largestPhoto(message['photo']);
  if (photo !== null) attachments.push(photo);
  const document = documentAttachment(message['document']);
  if (document !== null) attachments.push(document);
  if (text.length === 0 && attachments.length === 0) return ignored(updateId, 'empty-message');

  const normalized: NormalizedIncomingMessage = {
    channel: 'telegram',
    updateId,
    externalUserId,
    externalChatId: chatId,
    displayName: displayNameOf(from, externalUserId),
    text,
    attachments,
  };
  return { kind: 'message', message: normalized };
}

/** Extract the update id from any update shape we may hand to storage. */
export function readUpdateId(update: unknown): string | null {
  if (!isRecord(update)) return null;
  return int64String(update['update_id']);
}
