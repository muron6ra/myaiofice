'use client';

import type { TokenMetricsSummaryDto } from '@myaioffice/shared';
import { Bell, Coins, Cpu, ShieldCheck, Sparkles, Wifi, WifiOff } from 'lucide-react';
import type { UiMode } from '@/store/office-store';

/** Props for the top metrics and connection status bar. */
export interface TokenCostBarProps {
  /** Aggregated project or task token/cost metrics; renders zeroed stats when null. */
  metrics: TokenMetricsSummaryDto | null;
  /** Whether the live WebSocket stream to the daemon is connected. */
  wsConnected: boolean;
  /** Opens the NotificationSettingsModal. */
  onOpenNotifications: () => void;
  /** Optional active project display name shown on the left side of the bar. */
  activeProjectName?: string | null;
  /** Current UI complexity mode ('advanced' shows full metrics; 'simple' hides USD/token metrics). */
  uiMode?: UiMode;
  /** Toggles between Simple Mode and Advanced Mode. */
  onToggleUiMode?: () => void;
}

function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}

function formatCachePercent(ratio: number): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const pct = Math.round(clamped * 1000) / 10;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

/**
 * Top header bar displaying live token usage, prompt-cache hit savings,
 * cumulative USD cost, WebSocket connectivity, and notification settings access.
 */
export function TokenCostBar({
  metrics,
  wsConnected,
  onOpenNotifications,
  activeProjectName,
  uiMode = 'advanced',
  onToggleUiMode,
}: TokenCostBarProps) {
  const isSimpleMode = uiMode === 'simple';
  const inputTokens = metrics?.totalInputTokens ?? 0;
  const cachedTokens = metrics?.totalCachedInputTokens ?? 0;
  const outputTokens = metrics?.totalOutputTokens ?? 0;
  const totalCostUsd = metrics?.totalCostUsd ?? 0;
  const cacheHitRatio = metrics?.cacheHitRatio ?? 0;
  const callCount = metrics?.callCount ?? 0;
  const cachePercentLabel = formatCachePercent(cacheHitRatio);
  const hasCacheSavings = cachedTokens > 0 || cacheHitRatio > 0;

  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/90 px-4 py-2.5 text-xs text-slate-200 backdrop-blur">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-2.5 w-2.5 rounded-full bg-indigo-400 shadow-[0_0_8px_rgba(129,140,248,0.8)]" />
          <span className="text-sm font-semibold tracking-tight text-slate-100">MyAiOffice</span>
          {activeProjectName ? (
            <span className="rounded-md border border-slate-700 bg-slate-800/80 px-2 py-0.5 text-[11px] font-medium text-slate-300">
              {activeProjectName}
            </span>
          ) : null}
        </div>

        <div className="hidden h-4 w-px bg-slate-800 sm:block" aria-hidden="true" />

        {isSimpleMode ? (
          <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-950/40 px-2.5 py-1 text-[11px] font-medium text-emerald-200">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            <span>Yerel Mod • API Maliyeti Yok</span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5 rounded-md border border-slate-800 bg-slate-950/70 px-2.5 py-1">
              <Cpu className="h-3.5 w-3.5 text-slate-400" />
              <span className="text-slate-400">Girdi:</span>
              <span className="font-mono font-medium text-slate-100">{formatNumber(inputTokens)}</span>
            </div>

            <div
              className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 ${
                hasCacheSavings
                  ? 'border-emerald-500/40 bg-emerald-950/35 text-emerald-200'
                  : 'border-slate-800 bg-slate-950/70 text-slate-300'
              }`}
              title="Prompt-cache üzerinden yeniden kullanılan girdi tokenları"
            >
              <Sparkles
                className={`h-3.5 w-3.5 ${hasCacheSavings ? 'text-emerald-400' : 'text-slate-500'}`}
              />
              <span className={hasCacheSavings ? 'text-emerald-300/90' : 'text-slate-400'}>
                Önbellek:
              </span>
              <span className="font-mono font-medium">{formatNumber(cachedTokens)}</span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${
                  hasCacheSavings
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                {cachePercentLabel}
              </span>
            </div>

            <div className="flex items-center gap-1.5 rounded-md border border-slate-800 bg-slate-950/70 px-2.5 py-1">
              <span className="text-slate-400">Çıktı:</span>
              <span className="font-mono font-medium text-slate-100">{formatNumber(outputTokens)}</span>
            </div>

            <div className="flex items-center gap-1.5 rounded-md border border-slate-800 bg-slate-950/70 px-2.5 py-1">
              <Coins className="h-3.5 w-3.5 text-amber-400" />
              <span className="text-slate-400">Maliyet:</span>
              <span className="font-mono font-semibold text-amber-300">
                ${totalCostUsd.toFixed(4)}
              </span>
              <span className="text-[11px] text-slate-500">({callCount} çağrı)</span>
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center gap-2.5">
        <button
          type="button"
          aria-pressed={isSimpleMode}
          onClick={onToggleUiMode}
          title={
            isSimpleMode
              ? 'Basit Mod açık (yalnızca yerel modeller). Gelişmiş Moda dönmek için tıklayın.'
              : 'Basit Mod: Yalnızca yerel modellerle (Ollama / CLI) maliyetsiz öğrenme modu'
          }
          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
            isSimpleMode
              ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
              : 'border-slate-700 bg-slate-800/90 text-slate-200 hover:border-indigo-500/50 hover:bg-slate-800'
          }`}
        >
          <Sparkles
            className={`h-3.5 w-3.5 ${isSimpleMode ? 'text-emerald-400' : 'text-indigo-400'}`}
            aria-hidden="true"
          />
          <span>{isSimpleMode ? 'Basit Mod Açık' : 'Basit Mod'}</span>
        </button>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
            wsConnected
              ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-300'
              : 'border-rose-500/40 bg-rose-950/40 text-rose-300'
          }`}
          role="status"
          aria-live="polite"
        >
          {wsConnected ? (
            <>
              <Wifi className="h-3.5 w-3.5 text-emerald-400" />
              <span>Canlı</span>
            </>
          ) : (
            <>
              <WifiOff className="h-3.5 w-3.5 text-rose-400" />
              <span>Bağlantı Yok</span>
            </>
          )}
        </span>

        <button
          type="button"
          onClick={onOpenNotifications}
          aria-label="Bildirim Ayarları"
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 transition hover:border-slate-600 hover:bg-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
        >
          <Bell className="h-3.5 w-3.5 text-indigo-400" />
          <span>Bildirimler</span>
        </button>
      </div>
    </header>
  );
}
