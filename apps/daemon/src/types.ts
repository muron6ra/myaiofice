import type { McpHub, OfficeDatabase, OfficeOrchestrator, Repositories } from '@myaioffice/core';
import type {
  CliBackendStatus,
  NotificationSettingsDto,
  OllamaDiscoveryResult,
  UpdateNotificationSettingsInput,
  WsServerEvent,
} from '@myaioffice/shared';

/** Runtime notification channel configuration (includes sensitive tokens never returned by DTOs). */
export interface NotificationRuntimeConfig {
  telegramBotToken: string | null;
  telegramChatId: string | null;
  webhookUrl: string | null;
  desktopNotificationsEnabled: boolean;
  telegramWebhookSecret?: string | null;
}

/** Daemon HTTP/WS server, database, CORS, and initial notification configuration. */
export interface DaemonConfig {
  host: string;
  port: number;
  dbPath: string;
  corsOrigins: string[];
  initialNotifications?: Partial<NotificationRuntimeConfig>;
}

/** Structural subset of a `ws` / `@fastify/websocket` socket used by StreamHub. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

/** WebSocket broadcast hub contract consumed by routes and daemon server bootstrap. */
export interface StreamHubInterface {
  registerSocket(socket: WebSocketLike): void;
  broadcast(event: WsServerEvent): void;
  getClientCount(): number;
  closeAll(): void;
}

/** Multi-channel notification dispatcher and Telegram webhook handler contract. */
export interface NotifierInterface {
  getSettings(): NotificationSettingsDto;
  updateSettings(input: UpdateNotificationSettingsInput): NotificationSettingsDto;
  notifyEvent(
    event: WsServerEvent,
    extra?: { projectName?: string; telegramChatId?: string | null },
  ): Promise<void>;
  handleTelegramWebhook(
    payload: unknown,
    secretHeader?: string,
  ): Promise<{ ok: boolean; resolvedApprovalId?: string }>;
}

/** Shared daemon runtime dependencies injected into Fastify route plugins and WS handlers. */
export interface DaemonContext {
  config: DaemonConfig;
  db: OfficeDatabase;
  repos: Repositories;
  orchestrator: OfficeOrchestrator;
  mcpHub: McpHub;
  streamHub: StreamHubInterface;
  notifier: NotifierInterface;
  startedAt: number;
  /** Optional runtime/test override for local CLI agent backend discovery. */
  discoverCliBackends?: () => Promise<CliBackendStatus[]>;
  /** Optional runtime/test override for local Ollama model discovery. */
  discoverOllamaModels?: () => Promise<OllamaDiscoveryResult>;
}
