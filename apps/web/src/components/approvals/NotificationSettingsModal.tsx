'use client';

import { useEffect, useState } from 'react';
import {
  UpdateNotificationSettingsInputSchema,
  type NotificationSettingsDto,
  type UpdateNotificationSettingsInput,
} from '@myaioffice/shared';
import { Bell, Lock, Send, Webhook, X } from 'lucide-react';

/** Props for configuring desktop, Telegram, and generic webhook notifications. */
export interface NotificationSettingsModalProps {
  /** Controls modal visibility. */
  isOpen: boolean;
  /** Closes the modal without saving. */
  onClose: () => void;
  /** Current redacted notification settings from the daemon (never contains raw bot token). */
  settings: NotificationSettingsDto | null;
  /** Saves validated notification changes to the daemon. */
  onSave: (input: UpdateNotificationSettingsInput) => void | Promise<void>;
}

/**
 * Modal for configuring Desktop notifications, write-only Telegram Bot Token
 * (displays "Kayıtlı (Gizli)" badge without revealing secrets), Telegram Chat ID,
 * and generic Webhook URL.
 */
export function NotificationSettingsModal({
  isOpen,
  onClose,
  settings,
  onSave,
}: NotificationSettingsModalProps) {
  const [desktopEnabled, setDesktopEnabled] = useState(false);
  const [telegramBotToken, setTelegramBotToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [telegramChatId, setTelegramChatId] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setDesktopEnabled(settings?.desktopNotificationsEnabled ?? false);
    setTelegramBotToken('');
    setClearToken(false);
    setTelegramChatId(settings?.telegramChatId ?? '');
    setWebhookUrl(settings?.webhookUrl ?? '');
    setErrorMessage(null);
  }, [isOpen, settings]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !saving) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, saving, onClose]);

  if (!isOpen) {
    return null;
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (saving) {
      return;
    }

    const trimmedToken = telegramBotToken.trim();
    const trimmedChatId = telegramChatId.trim();
    const trimmedWebhook = webhookUrl.trim();

    if (trimmedWebhook) {
      try {
        new URL(trimmedWebhook);
      } catch {
        setErrorMessage("Geçerli bir Webhook URL'si girin (örn. https://example.com/webhook).");
        return;
      }
    }

    const payload: UpdateNotificationSettingsInput = {
      desktopNotificationsEnabled: desktopEnabled,
      telegramChatId: trimmedChatId ? trimmedChatId : null,
      webhookUrl: trimmedWebhook ? trimmedWebhook : null,
      ...(clearToken
        ? { telegramBotToken: null }
        : trimmedToken
          ? { telegramBotToken: trimmedToken }
          : {}),
    };

    const parsed = UpdateNotificationSettingsInputSchema.safeParse(payload);
    if (!parsed.success) {
      setErrorMessage('Bildirim ayarları doğrulanamadı. Lütfen alanları kontrol edin.');
      return;
    }

    setSaving(true);
    setErrorMessage(null);
    try {
      await onSave(parsed.data);
      onClose();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Bildirim ayarları kaydedilirken hata oluştu.',
      );
    } finally {
      setSaving(false);
    }
  }

  const tokenConfigured = Boolean(settings?.telegramBotTokenConfigured) && !clearToken;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="notification-settings-title"
    >
      <form
        onSubmit={handleSubmit}
        noValidate
        className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-indigo-400" />
            <h2 id="notification-settings-title" className="text-sm font-semibold text-slate-100">
              Bildirim Ayarları
            </h2>
          </div>
          <button
            type="button"
            aria-label="Kapat"
            disabled={saving}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700 hover:text-white disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          {/* Desktop Toggle */}
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 py-3">
            <div>
              <span className="block text-xs font-semibold text-slate-100">
                Masaüstü Bildirimleri
              </span>
              <span className="block text-[11px] text-slate-400">
                Onay istekleri, devre kesici ve görev tamamlanmalarında tarayıcı bildirimi göster.
              </span>
            </div>
            <input
              type="checkbox"
              checked={desktopEnabled}
              disabled={saving}
              onChange={(e) => setDesktopEnabled(e.target.checked)}
              className="h-4 w-4 accent-indigo-500"
            />
          </label>

          {/* Write-only Telegram Bot Token */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="telegram-bot-token-input"
                className="flex items-center gap-1.5 text-xs font-medium text-slate-200"
              >
                <Lock className="h-3.5 w-3.5 text-amber-400" />
                <span>Telegram Bot Token</span>
              </label>
              {tokenConfigured ? (
                <div className="flex items-center gap-2">
                  <span className="rounded-full border border-emerald-500/40 bg-emerald-950/45 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                    Kayıtlı (Gizli)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setClearToken(true);
                      setTelegramBotToken('');
                    }}
                    className="text-[11px] text-rose-400 hover:underline"
                  >
                    Tokenı Temizle
                  </button>
                </div>
              ) : clearToken ? (
                <button
                  type="button"
                  onClick={() => setClearToken(false)}
                  className="text-[11px] text-slate-400 hover:underline"
                >
                  Silme İsteğini Geri Al
                </button>
              ) : null}
            </div>
            <input
              id="telegram-bot-token-input"
              type="password"
              autoComplete="new-password"
              value={telegramBotToken}
              disabled={saving}
              onChange={(e) => {
                setClearToken(false);
                setTelegramBotToken(e.target.value);
              }}
              placeholder={
                tokenConfigured
                  ? 'Yeni token girin (boş bırakılırsa mevcut korunur)'
                  : '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11'
              }
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {/* Telegram Chat ID */}
          <div className="space-y-1.5">
            <label
              htmlFor="telegram-chat-id-input"
              className="flex items-center gap-1.5 text-xs font-medium text-slate-200"
            >
              <Send className="h-3.5 w-3.5 text-sky-400" />
              <span>Telegram Chat ID</span>
            </label>
            <input
              id="telegram-chat-id-input"
              type="text"
              value={telegramChatId}
              disabled={saving}
              onChange={(e) => setTelegramChatId(e.target.value)}
              placeholder="-1001234567890"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {/* Generic Webhook URL */}
          <div className="space-y-1.5">
            <label
              htmlFor="webhook-url-input"
              className="flex items-center gap-1.5 text-xs font-medium text-slate-200"
            >
              <Webhook className="h-3.5 w-3.5 text-indigo-400" />
              <span>Webhook URL</span>
            </label>
            <input
              id="webhook-url-input"
              type="text"
              value={webhookUrl}
              disabled={saving}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://hooks.example.com/myaioffice"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {errorMessage ? (
            <p className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-300" role="alert">
              {errorMessage}
            </p>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-slate-800 px-5 py-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            Vazgeç
          </button>
          <button
            type="submit"
            disabled={saving}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
          >
            Kaydet
          </button>
        </div>
      </form>
    </div>
  );
}
