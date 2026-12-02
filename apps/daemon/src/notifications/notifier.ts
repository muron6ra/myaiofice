import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { SecretRedactor } from '@myaioffice/core';
import {
  UpdateNotificationSettingsInputSchema,
  type NotificationSettingsDto,
  type TaskStatus,
  type UpdateNotificationSettingsInput,
  type WsServerEvent,
} from '@myaioffice/shared';
import type { NotificationRuntimeConfig, NotifierInterface } from '../types.js';

/** Payload delivered to desktop notification hooks. */
export interface DesktopNotificationPayload {
  title: string;
  body: string;
  eventType: WsServerEvent['type'];
  projectId: string;
  projectName?: string;
}

export type DesktopNotifierFn = (payload: DesktopNotificationPayload) => Promise<void> | void;

export type ApprovalActionHandler = (
  approvalId: string,
  approved: boolean,
  reviewerNote?: string,
) => Promise<unknown> | unknown;

/** Configuration and injectable transport dependencies for `OfficeNotifier`. */
export interface OfficeNotifierOptions {
  initialConfig?: Partial<NotificationRuntimeConfig>;
  fetchImpl?: typeof fetch;
  desktopNotifierFn?: DesktopNotifierFn;
  onApprovalAction?: ApprovalActionHandler;
  resolveProjectChatId?: (
    projectId: string,
  ) => Promise<string | null | undefined> | string | null | undefined;
  secretRedactor?: SecretRedactor;
  onError?: (message: string, error?: unknown) => void;
}

const NOTIFIABLE_TASK_STATUSES = new Set<TaskStatus>([
  'BLOCKED_ON_USER',
  'CIRCUIT_BROKEN',
  'COMPLETED',
  'FAILED',
]);

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function escapeTelegramMarkdown(text: string): string {
  return text.replace(/([_*`\[])/g, '\\$1');
}

function escapeTelegramCodeSpan(text: string): string {
  return text.replace(/`/g, "'");
}

function secretsMatch(expected: string, actual: string | undefined): boolean {
  if (typeof actual !== 'string') {
    return false;
  }
  const expectedHash = createHash('sha256').update(expected, 'utf8').digest();
  const actualHash = createHash('sha256').update(actual, 'utf8').digest();
  return timingSafeEqual(expectedHash, actualHash);
}

function defaultDesktopNotify(payload: DesktopNotificationPayload): Promise<void> {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    try {
      if (process.platform === 'win32') {
        const psScript = [
          'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
          '$n = New-Object System.Windows.Forms.NotifyIcon',
          '$n.Icon = [System.Drawing.SystemIcons]::Information',
          '$n.Visible = $true',
          '$n.ShowBalloonTip(4000, $env:MYAIOFFICE_NOTIFY_TITLE, $env:MYAIOFFICE_NOTIFY_BODY, [System.Windows.Forms.ToolTipIcon]::Info)',
          'Start-Sleep -Milliseconds 300',
          '$n.Dispose()',
        ].join('; ');

        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
          {
            windowsHide: true,
            timeout: 5000,
            env: {
              ...process.env,
              MYAIOFFICE_NOTIFY_TITLE: payload.title.slice(0, 120),
              MYAIOFFICE_NOTIFY_BODY: payload.body.slice(0, 300),
            },
          },
          () => resolve(),
        );
        return;
      }

      if (process.platform === 'linux') {
        execFile(
          'notify-send',
          [payload.title.slice(0, 120), payload.body.slice(0, 300)],
          { timeout: 5000 },
          () => resolve(),
        );
        return;
      }

      if (process.platform === 'darwin') {
        const script =
          'on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)\nend run';
        execFile(
          'osascript',
          ['-e', script, payload.title.slice(0, 120), payload.body.slice(0, 300)],
          { timeout: 5000 },
          () => resolve(),
        );
        return;
      }
    } catch {
      // Ignore headless/desktop dispatch failures.
    }
    resolve();
  });
}

function isHighSignalEvent(event: WsServerEvent): boolean {
  if (event.type === 'approval_created') {
    return true;
  }
  if (event.type === 'task_state_changed') {
    return NOTIFIABLE_TASK_STATUSES.has(event.taskRun.status);
  }
  return false;
}

/**
 * Dispatches high-signal notifications across Desktop, generic Webhook, and Telegram
 * Bot API, and processes incoming Telegram approval callbacks/commands safely.
 */
export class OfficeNotifier implements NotifierInterface {
  private readonly config: NotificationRuntimeConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly desktopNotifierFn: DesktopNotifierFn;
  private readonly onApprovalAction?: ApprovalActionHandler;
  private readonly resolveProjectChatId?: OfficeNotifierOptions['resolveProjectChatId'];
  private readonly secretRedactor: SecretRedactor;
  private readonly onError?: (message: string, error?: unknown) => void;

  constructor(options: OfficeNotifierOptions = {}) {
    this.config = {
      telegramBotToken: normalizeOptionalString(options.initialConfig?.telegramBotToken),
      telegramChatId: normalizeOptionalString(options.initialConfig?.telegramChatId),
      webhookUrl: normalizeOptionalString(options.initialConfig?.webhookUrl),
      desktopNotificationsEnabled:
        options.initialConfig?.desktopNotificationsEnabled ?? true,
      telegramWebhookSecret: normalizeOptionalString(
        options.initialConfig?.telegramWebhookSecret,
      ),
    };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.desktopNotifierFn = options.desktopNotifierFn ?? defaultDesktopNotify;
    this.onApprovalAction = options.onApprovalAction;
    this.resolveProjectChatId = options.resolveProjectChatId;
    this.secretRedactor = options.secretRedactor ?? new SecretRedactor();
    this.onError = options.onError;
  }

  getSettings(): NotificationSettingsDto {
    return {
      telegramBotTokenConfigured: Boolean(this.config.telegramBotToken),
      telegramChatId: this.config.telegramChatId,
      webhookUrl: this.config.webhookUrl,
      desktopNotificationsEnabled: this.config.desktopNotificationsEnabled,
    };
  }

  updateSettings(input: UpdateNotificationSettingsInput): NotificationSettingsDto {
    const parsed = UpdateNotificationSettingsInputSchema.parse(input);
    if (parsed.telegramBotToken !== undefined) {
      this.config.telegramBotToken = normalizeOptionalString(parsed.telegramBotToken);
    }
    if (parsed.telegramChatId !== undefined) {
      this.config.telegramChatId = normalizeOptionalString(parsed.telegramChatId);
    }
    if (parsed.webhookUrl !== undefined) {
      this.config.webhookUrl = normalizeOptionalString(parsed.webhookUrl);
    }
    if (parsed.desktopNotificationsEnabled !== undefined) {
      this.config.desktopNotificationsEnabled = parsed.desktopNotificationsEnabled;
    }
    return this.getSettings();
  }

  async notifyEvent(
    event: WsServerEvent,
    extra?: { projectName?: string; telegramChatId?: string | null },
  ): Promise<void> {
    if (!isHighSignalEvent(event)) {
      return;
    }

    const formatted = this.formatEventNotification(event, extra?.projectName);
    const tasks: Array<Promise<void>> = [];

    if (this.config.desktopNotificationsEnabled) {
      tasks.push(
        this.dispatchDesktop({
          title: formatted.title,
          body: formatted.summary,
          eventType: event.type,
          projectId: event.projectId,
          projectName: extra?.projectName,
        }),
      );
    }

    if (this.config.webhookUrl) {
      tasks.push(
        this.dispatchWebhook(
          this.config.webhookUrl,
          event,
          formatted.summary,
          extra?.projectName,
        ),
      );
    }

    if (this.config.telegramBotToken) {
      const chatId = await this.resolveTelegramChatId(event.projectId, extra?.telegramChatId);
      if (chatId) {
        tasks.push(
          this.dispatchTelegram(
            this.config.telegramBotToken,
            chatId,
            formatted.telegramText,
            event,
          ),
        );
      }
    }

    await Promise.allSettled(tasks);
  }

  async handleTelegramWebhook(
    payload: unknown,
    secretHeader?: string,
  ): Promise<{ ok: boolean; resolvedApprovalId?: string }> {
    if (
      !this.config.telegramWebhookSecret ||
      !secretsMatch(this.config.telegramWebhookSecret, secretHeader)
    ) {
      return { ok: false };
    }

    if (this.config.telegramChatId) {
      const incomingChatId = this.extractTelegramChatId(payload);
      if (incomingChatId !== null && incomingChatId !== this.config.telegramChatId) {
        return { ok: false };
      }
    }

    const action = this.parseTelegramAction(payload);
    if (!action) {
      return { ok: false };
    }

    if (this.onApprovalAction) {
      try {
        await this.onApprovalAction(action.approvalId, action.approved, action.note);
      } catch (error) {
        this.reportError('Failed to resolve approval from Telegram webhook', error);
        return { ok: false };
      }
    }

    return { ok: true, resolvedApprovalId: action.approvalId };
  }

  private async resolveTelegramChatId(
    projectId: string,
    explicitChatId?: string | null,
  ): Promise<string | null> {
    const direct = normalizeOptionalString(explicitChatId);
    if (direct) {
      return direct;
    }
    if (this.resolveProjectChatId) {
      try {
        const resolved = normalizeOptionalString(await this.resolveProjectChatId(projectId));
        if (resolved) {
          return resolved;
        }
      } catch (error) {
        this.reportError('Failed to resolve project Telegram chat ID', error);
      }
    }
    return this.config.telegramChatId;
  }

  private async dispatchDesktop(payload: DesktopNotificationPayload): Promise<void> {
    try {
      await this.desktopNotifierFn(payload);
    } catch (error) {
      this.reportError('Desktop notification dispatch failed', error);
    }
  }

  private async dispatchWebhook(
    webhookUrl: string,
    event: WsServerEvent,
    summary: string,
    projectName?: string,
  ): Promise<void> {
    try {
      const redactedPayload = this.redactValue(event);
      const response = await this.fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventType: event.type,
          projectId: event.projectId,
          projectName: projectName ?? null,
          summary,
          payload: redactedPayload,
          timestamp: Date.now(),
        }),
      });
      if (!response.ok) {
        this.reportError(`Webhook notification returned HTTP ${response.status}`);
      }
    } catch (error) {
      this.reportError('Webhook notification dispatch failed', error);
    }
  }

  private async dispatchTelegram(
    botToken: string,
    chatId: string,
    text: string,
    event: WsServerEvent,
  ): Promise<void> {
    const scrubToken = (value: string): string =>
      botToken.length > 0 ? value.split(botToken).join('[REDACTED]') : value;

    try {
      const body: Record<string, unknown> = {
        chat_id: chatId,
        text,
        parse_mode: 'Markdown',
      };

      if (event.type === 'approval_created') {
        body.reply_markup = {
          inline_keyboard: [
            [
              { text: '✅ Onayla', callback_data: `approve:${event.approval.id}` },
              { text: '❌ Reddet', callback_data: `reject:${event.approval.id}` },
            ],
          ],
        };
      }

      const response = await this.fetchImpl(
        `https://api.telegram.org/bot${botToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) {
        this.reportError(scrubToken(`Telegram sendMessage returned HTTP ${response.status}`));
      }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      this.reportError(
        'Telegram notification dispatch failed',
        new Error(scrubToken(rawMessage)),
      );
    }
  }

  private formatEventNotification(
    event: WsServerEvent,
    projectName?: string,
  ): { title: string; summary: string; telegramText: string } {
    const projectLabel = projectName ? `${projectName} (${event.projectId})` : event.projectId;

    if (event.type === 'approval_created') {
      const { approval } = event;
      const detailSource =
        approval.payload.command ??
        approval.payload.toolName ??
        approval.payload.targetBranch ??
        approval.payload.reason ??
        approval.actionKind;
      const safeDetail = this.redactText(detailSource).slice(0, 220);
      const title = `Approval Required — ${projectName ?? event.projectId}`;
      const summary = this.redactText(
        `[${approval.actionKind}] ${safeDetail} (approval: ${approval.id})`,
      );
      const telegramText = [
        `*Approval Required*`,
        `Project: *${escapeTelegramMarkdown(projectLabel)}*`,
        `Action: \`${escapeTelegramCodeSpan(approval.actionKind)}\``,
        `Detail: \`${escapeTelegramCodeSpan(safeDetail)}\``,
        `Approval ID: \`${escapeTelegramCodeSpan(approval.id)}\``,
      ].join('\n');

      return { title, summary, telegramText };
    }

    if (event.type === 'task_state_changed') {
      const { taskRun } = event;
      const safeGoal = this.redactText(taskRun.goal).slice(0, 180);
      const title = `Task ${taskRun.status} — ${projectName ?? event.projectId}`;
      const summary = this.redactText(
        `Task "${safeGoal}" is ${taskRun.status} (cost: $${taskRun.spentUsd.toFixed(4)}, turns: ${taskRun.turnCount})`,
      );
      const telegramText = [
        `*Task ${escapeTelegramMarkdown(taskRun.status)}*`,
        `Project: *${escapeTelegramMarkdown(projectLabel)}*`,
        `Goal: ${escapeTelegramMarkdown(safeGoal)}`,
        `Turns: ${taskRun.turnCount} | Cost: $${taskRun.spentUsd.toFixed(4)}`,
      ].join('\n');

      return { title, summary, telegramText };
    }

    return {
      title: `MyAiOffice — ${event.type}`,
      summary: this.redactText(event.type),
      telegramText: escapeTelegramMarkdown(event.type),
    };
  }

  private extractTelegramChatId(payload: unknown): string | null {
    if (!isRecord(payload)) {
      return null;
    }

    const extractChatId = (chat: unknown): string | null => {
      if (!isRecord(chat)) {
        return null;
      }
      const chatId = chat.id;
      if (typeof chatId === 'number' && Number.isFinite(chatId)) {
        return String(chatId);
      }
      if (typeof chatId === 'string') {
        return chatId.trim();
      }
      return null;
    };

    if (isRecord(payload.callback_query)) {
      const msg = payload.callback_query.message;
      return isRecord(msg) ? extractChatId(msg.chat) : null;
    }

    if (isRecord(payload.message)) {
      return extractChatId(payload.message.chat);
    }

    return null;
  }

  private parseTelegramAction(
    payload: unknown,
  ): { approvalId: string; approved: boolean; note: string } | null {
    if (!isRecord(payload)) {
      return null;
    }

    if (isRecord(payload.callback_query)) {
      const cb = payload.callback_query;
      const data = typeof cb.data === 'string' ? cb.data.trim() : '';
      const match = /^(approve|reject):([^\s]+)$/.exec(data);
      if (!match) {
        return null;
      }
      const username =
        isRecord(cb.from) && typeof cb.from.username === 'string' ? cb.from.username : null;
      return {
        approved: match[1] === 'approve',
        approvalId: match[2]!,
        note: username
          ? `Resolved via Telegram by @${username}`
          : 'Resolved via Telegram inline button',
      };
    }

    if (isRecord(payload.message) && typeof payload.message.text === 'string') {
      const text = payload.message.text.trim();
      const match = /^\/(approve|reject)(?:@\w+)?\s+([^\s]+)(?:\s+([\s\S]+))?$/i.exec(text);
      if (!match) {
        return null;
      }
      const username =
        isRecord(payload.message.from) && typeof payload.message.from.username === 'string'
          ? payload.message.from.username
          : null;
      const explicitNote = match[3]?.trim();
      return {
        approved: match[1]!.toLowerCase() === 'approve',
        approvalId: match[2]!,
        note:
          explicitNote && explicitNote.length > 0
            ? explicitNote
            : username
              ? `Resolved via Telegram by @${username}`
              : 'Resolved via Telegram command',
      };
    }

    return null;
  }

  private redactText(text: string): string {
    let output = this.secretRedactor.redact(text);
    if (this.config.telegramBotToken) {
      output = output.split(this.config.telegramBotToken).join('[REDACTED]');
    }
    if (this.config.telegramWebhookSecret) {
      output = output.split(this.config.telegramWebhookSecret).join('[REDACTED]');
    }
    return output;
  }

  private redactValue<T>(value: T): T {
    if (typeof value === 'string') {
      return this.redactText(value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item)) as T;
    }
    if (value !== null && typeof value === 'object') {
      const redactedObj: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        redactedObj[key] = this.redactValue(entry);
      }
      return redactedObj as T;
    }
    return value;
  }

  private reportError(message: string, error?: unknown): void {
    const rawDetail = error instanceof Error ? `${message}: ${error.message}` : message;
    const safeMessage = this.redactText(rawDetail);
    if (this.onError) {
      this.onError(safeMessage);
    }
  }
}
