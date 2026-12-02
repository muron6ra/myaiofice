import os from 'node:os';
import path from 'node:path';
import type { DaemonConfig, NotificationRuntimeConfig } from './types.js';

export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 4310;
export const DEFAULT_CORS_ORIGINS: readonly string[] = [
  'http://127.0.0.1:3000',
  'http://localhost:3000',
];

function resolvePort(rawPort: string | undefined): number {
  if (!rawPort || rawPort.trim().length === 0) {
    return DEFAULT_DAEMON_PORT;
  }
  const parsed = Number(rawPort.trim());
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    return DEFAULT_DAEMON_PORT;
  }
  return parsed;
}

function readEnvNotifications(): Partial<NotificationRuntimeConfig> | undefined {
  const result: Partial<NotificationRuntimeConfig> = {};
  let hasAny = false;

  const botToken = process.env.MYAIOFFICE_TELEGRAM_BOT_TOKEN?.trim();
  if (botToken) {
    result.telegramBotToken = botToken;
    hasAny = true;
  }

  const chatId = process.env.MYAIOFFICE_TELEGRAM_CHAT_ID?.trim();
  if (chatId) {
    result.telegramChatId = chatId;
    hasAny = true;
  }

  const webhookUrl = process.env.MYAIOFFICE_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    result.webhookUrl = webhookUrl;
    hasAny = true;
  }

  const webhookSecret = process.env.MYAIOFFICE_TELEGRAM_WEBHOOK_SECRET?.trim();
  if (webhookSecret) {
    result.telegramWebhookSecret = webhookSecret;
    hasAny = true;
  }

  const desktopFlag = process.env.MYAIOFFICE_DESKTOP_NOTIFICATIONS?.trim().toLowerCase();
  if (desktopFlag === 'true' || desktopFlag === '1') {
    result.desktopNotificationsEnabled = true;
    hasAny = true;
  } else if (desktopFlag === 'false' || desktopFlag === '0') {
    result.desktopNotificationsEnabled = false;
    hasAny = true;
  }

  return hasAny ? result : undefined;
}

/** Loads daemon configuration from environment variables with optional programmatic overrides. */
export function loadDaemonConfig(overrides?: Partial<DaemonConfig>): DaemonConfig {
  const envHost = process.env.MYAIOFFICE_HOST?.trim();
  const envDbPath = process.env.MYAIOFFICE_DB_PATH?.trim();
  const defaultDbPath = path.join(os.homedir(), '.myaioffice', 'ai-office.db');

  const envNotifications = readEnvNotifications();
  const mergedNotifications =
    envNotifications || overrides?.initialNotifications
      ? { ...envNotifications, ...overrides?.initialNotifications }
      : undefined;

  return {
    host: overrides?.host ?? (envHost && envHost.length > 0 ? envHost : DEFAULT_DAEMON_HOST),
    port: overrides?.port ?? resolvePort(process.env.MYAIOFFICE_PORT),
    dbPath:
      overrides?.dbPath ?? (envDbPath && envDbPath.length > 0 ? envDbPath : defaultDbPath),
    corsOrigins: overrides?.corsOrigins
      ? [...overrides.corsOrigins]
      : [...DEFAULT_CORS_ORIGINS],
    ...(mergedNotifications ? { initialNotifications: mergedNotifications } : {}),
  };
}
