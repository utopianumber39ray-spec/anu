export type ChannelName = 'telegram';

export interface UserRecord {
  id: string;
  displayName: string;
  language: 'ar';
  adsOptIn: boolean;
  createdAt: string;
}

export interface ConversationRecord {
  id: string;
  userId: string;
  title: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface MessageRecord extends HistoryMessage {
  id: string;
  userId: string;
  conversationId: string;
  createdAt: string;
}

export interface IncomingAttachment {
  kind: 'photo' | 'document';
  fileId: string;
  fileUniqueId: string;
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
}

export interface NormalizedIncomingMessage {
  channel: ChannelName;
  updateId: string;
  externalUserId: string;
  externalChatId: string;
  displayName: string;
  text: string;
  attachments: IncomingAttachment[];
}

export type NormalizedTelegramUpdate =
  | { kind: 'message'; message: NormalizedIncomingMessage }
  | { kind: 'ignored'; updateId: string; reason: string }
  | { kind: 'unsupported'; updateId: string; externalUserId: string; externalChatId: string; displayName: string; reason: string };

export interface StoredAttachment extends IncomingAttachment {
  id: string;
  messageId: string;
  userId: string;
  localPath: string | null;
}

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface AgentRunRecord {
  id: string;
  userId: string;
  conversationId: string;
  inboundMessageId: string;
  externalChatId: string;
  status: RunStatus;
  inputText: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutboxRecord {
  id: string;
  userId: string;
  externalChatId: string;
  dedupeKey: string;
  runId: string | null;
  method: 'sendMessage' | 'sendDocument';
  payload: Record<string, unknown>;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface AgentRunRequest {
  runId: string;
  userId: string;
  conversationId: string;
  text: string;
  history: HistoryMessage[];
  attachments: StoredAttachment[];
  workspace: string;
}

export interface AgentArtifact {
  name: string;
  path: string;
  mimeType: string;
  sizeBytes: number;
}

export interface AgentRunResult {
  text: string;
  artifacts: AgentArtifact[];
}

export interface AgentRuntime {
  readonly name: 'hermes';
  run(request: AgentRunRequest, signal?: AbortSignal): Promise<AgentRunResult>;
  close(): Promise<void>;
}

export interface TelegramApi {
  call<T = unknown>(method: string, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  download(fileId: string, destination: string, signal?: AbortSignal): Promise<{ sizeBytes: number }>;
}

export interface TelegramWebhookOptions {
  secretToken: string;
  onUpdate: (update: unknown) => Promise<{ duplicate: boolean }>;
}

export interface SponsoredContent {
  text: string;
  url?: string;
}

export interface SponsorProvider {
  next(userId: string): Promise<SponsoredContent | null>;
}
