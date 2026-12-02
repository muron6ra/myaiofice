'use client';

import { useEffect, useState } from 'react';
import {
  UpdateTaskCircuitBreakerInputSchema,
  type SubtaskNode,
  type TaskRun,
  type TaskStatus,
  type UpdateTaskCircuitBreakerInput,
} from '@myaioffice/shared';
import {
  AlertTriangle,
  GitBranch,
  Lock,
  Play,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';

/** Props for the task autonomy, budget progress, and circuit breaker control panel. */
export interface CircuitBreakerToggleProps {
  /** Active TaskRun being inspected/controlled; shows idle guidance when null. */
  taskRun: TaskRun | null;
  /** Optional subtask list for the task, used to ensure failure cap increases clear tripped nodes. */
  subtasks?: SubtaskNode[];
  /** Callback dispatching partial circuit breaker updates to the daemon. */
  onUpdateCircuitBreaker: (
    taskRunId: string,
    patch: UpdateTaskCircuitBreakerInput,
  ) => void | Promise<void>;
  /** Disables interactive controls externally (e.g. while another request is in flight). */
  disabled?: boolean;
}

const TASK_STATUS_STYLES: Record<TaskStatus, string> = {
  QUEUED: 'border-slate-700 bg-slate-800 text-slate-300',
  ROUTING: 'border-indigo-500/40 bg-indigo-950/50 text-indigo-300',
  PLANNING: 'border-violet-500/40 bg-violet-950/50 text-violet-300',
  RUNNING: 'border-sky-500/40 bg-sky-950/50 text-sky-300',
  DISCUSSING: 'border-cyan-500/40 bg-cyan-950/50 text-cyan-300',
  BLOCKED_ON_USER: 'border-orange-500/50 bg-orange-950/50 text-orange-300',
  CIRCUIT_BROKEN: 'border-rose-500/60 bg-rose-950/60 text-rose-200',
  APPROVAL_REQUIRED: 'border-amber-500/50 bg-amber-950/50 text-amber-200',
  COMPLETED: 'border-emerald-500/40 bg-emerald-950/50 text-emerald-300',
  FAILED: 'border-rose-600/50 bg-rose-950/50 text-rose-300',
};

interface LimitDraft {
  maxBudgetUsd: string;
  maxTurns: string;
  maxDiscussionRounds: string;
  maxIdenticalFailures: string;
}

function toDraft(taskRun: TaskRun): LimitDraft {
  return {
    maxBudgetUsd: String(taskRun.cbConfig.maxBudgetUsd),
    maxTurns: String(taskRun.cbConfig.maxTurns),
    maxDiscussionRounds: String(taskRun.cbConfig.maxDiscussionRounds),
    maxIdenticalFailures: String(taskRun.cbConfig.maxIdenticalFailures),
  };
}

function progressBarColor(ratio: number, isDisabledMode: boolean): string {
  if (isDisabledMode) {
    return 'bg-amber-400';
  }
  if (ratio >= 0.95) {
    return 'bg-rose-500';
  }
  if (ratio >= 0.75) {
    return 'bg-amber-400';
  }
  return 'bg-emerald-400';
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Displays active TaskRun status, branch info, budget & turn meters,
 * the prominent Circuit Breaker switch ("Koruma Açık" <-> "Devre Kesici Kapalı / Tam Otonom"),
 * inline guardrail thresholds, CIRCUIT_BROKEN recovery actions, and the invariant PolicyGate notice.
 */
export function CircuitBreakerToggle({
  taskRun,
  subtasks = [],
  onUpdateCircuitBreaker,
  disabled = false,
}: CircuitBreakerToggleProps) {
  const [draft, setDraft] = useState<LimitDraft>(() =>
    taskRun
      ? toDraft(taskRun)
      : {
          maxBudgetUsd: '2',
          maxTurns: '40',
          maxDiscussionRounds: '6',
          maxIdenticalFailures: '3',
        },
  );
  const [submitting, setSubmitting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (taskRun) {
      setDraft(toDraft(taskRun));
      setValidationError(null);
    }
  }, [
    taskRun?.id,
    taskRun?.cbConfig.maxBudgetUsd,
    taskRun?.cbConfig.maxTurns,
    taskRun?.cbConfig.maxDiscussionRounds,
    taskRun?.cbConfig.maxIdenticalFailures,
  ]);

  const safetyNotice = (
    <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-950/25 px-3 py-2 text-[11px] leading-relaxed text-amber-200/90">
      <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
      <span>
        Devre kesiciler kapansa dahi git push / ana dala merge / deploy onay kapısı aktif kalır.
      </span>
    </div>
  );

  if (!taskRun) {
    return (
      <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/75 p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100">Otonomi & Devre Kesici</h2>
          <span className="rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400">
            Beklemede
          </span>
        </div>
        <p className="text-xs text-slate-400">
          Bir görev başlatıldığında bütçe, tur sınırı ve devre kesici kontrolleri burada görünür.
        </p>
        {safetyNotice}
      </section>
    );
  }

  const isEnabled = taskRun.cbConfig.mode === 'enabled';
  const isBusy = disabled || submitting;
  const budgetRatio =
    taskRun.cbConfig.maxBudgetUsd > 0
      ? Math.min(1, taskRun.spentUsd / taskRun.cbConfig.maxBudgetUsd)
      : 0;
  const turnRatio =
    taskRun.cbConfig.maxTurns > 0
      ? Math.min(1, taskRun.turnCount / taskRun.cbConfig.maxTurns)
      : 0;

  function applyPatch(patch: UpdateTaskCircuitBreakerInput) {
    if (!taskRun || isBusy) {
      return;
    }
    setValidationError(null);
    try {
      const result = onUpdateCircuitBreaker(taskRun.id, patch);
      if (isPromiseLike(result)) {
        setSubmitting(true);
        void Promise.resolve(result)
          .catch((err) => {
            setValidationError(
              err instanceof Error ? err.message : 'Devre kesici ayarı güncellenemedi.',
            );
          })
          .finally(() => {
            setSubmitting(false);
          });
      }
    } catch (err) {
      setValidationError(
        err instanceof Error ? err.message : 'Devre kesici ayarı güncellenemedi.',
      );
    }
  }

  function handleToggleMode() {
    applyPatch({ mode: isEnabled ? 'disabled' : 'enabled' });
  }

  function handleRaiseAndResume() {
    if (!taskRun) {
      return;
    }
    const maxObservedFailures = subtasks.reduce(
      (max, node) => Math.max(max, node.identicalFailureCount),
      0,
    );
    const nextBudget = Number(
      Math.max(taskRun.cbConfig.maxBudgetUsd * 2, taskRun.spentUsd + 1.5).toFixed(2),
    );
    const nextTurns = Math.max(taskRun.cbConfig.maxTurns + 20, taskRun.turnCount + 20);
    const nextDiscussion = taskRun.cbConfig.maxDiscussionRounds + 4;
    const nextIdenticalFailures = Math.max(
      taskRun.cbConfig.maxIdenticalFailures + 2,
      maxObservedFailures + 2,
    );

    applyPatch({
      mode: 'enabled',
      maxBudgetUsd: nextBudget,
      maxTurns: nextTurns,
      maxDiscussionRounds: nextDiscussion,
      maxIdenticalFailures: nextIdenticalFailures,
    });
  }

  function handleSaveLimits(event: React.FormEvent) {
    event.preventDefault();
    const candidate: UpdateTaskCircuitBreakerInput = {
      maxBudgetUsd: Number(draft.maxBudgetUsd),
      maxTurns: Number(draft.maxTurns),
      maxDiscussionRounds: Number(draft.maxDiscussionRounds),
      maxIdenticalFailures: Number(draft.maxIdenticalFailures),
    };

    const parsed = UpdateTaskCircuitBreakerInputSchema.safeParse(candidate);
    if (!parsed.success) {
      setValidationError(
        'Lütfen geçerli limitler girin (bütçe > 0, tur ve hata >= 1, tartışma >= 0).',
      );
      return;
    }

    applyPatch(parsed.data);
  }

  return (
    <section className="space-y-3.5 rounded-xl border border-slate-800 bg-slate-900/80 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${
                TASK_STATUS_STYLES[taskRun.status]
              }`}
            >
              {taskRun.status}
            </span>
            <span className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-950/70 px-2 py-0.5 font-mono text-[11px] text-slate-300">
              <GitBranch className="h-3 w-3 text-indigo-400" />
              <span>{taskRun.taskBranch}</span>
              <span className="text-slate-500">→ {taskRun.baseBranch}</span>
            </span>
          </div>
          <p className="truncate text-xs text-slate-300" title={taskRun.goal}>
            {taskRun.goal}
          </p>
        </div>
      </div>

      {/* Devre Kesici Anahtarı */}
      <div
        className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 transition ${
          isEnabled
            ? 'border-emerald-500/35 bg-emerald-950/20'
            : 'border-amber-500/45 bg-amber-950/25'
        }`}
      >
        <div className="flex items-center gap-2.5">
          {isEnabled ? (
            <ShieldCheck className="h-5 w-5 shrink-0 text-emerald-400" />
          ) : (
            <ShieldAlert className="h-5 w-5 shrink-0 text-amber-400" />
          )}
          <div>
            <div className="text-xs font-semibold text-slate-100">
              {isEnabled ? 'Koruma Açık' : 'Devre Kesici Kapalı / Tam Otonom'}
            </div>
            <div className="text-[11px] text-slate-400">
              {isEnabled
                ? 'Bütçe, tur ve tekrarlayan hata sınırları devrede.'
                : 'Limit durdurmaları devre dışı; görev kesintisiz ilerler.'}
            </div>
          </div>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={isEnabled}
          aria-label="Devre Kesici Anahtarı"
          disabled={isBusy}
          onClick={handleToggleMode}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 ${
            isEnabled
              ? 'border-emerald-400/50 bg-emerald-500'
              : 'border-amber-400/50 bg-amber-500'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-slate-950 shadow transition ${
              isEnabled ? 'translate-x-6' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {/* CIRCUIT_BROKEN Hızlı Kurtarma Aksiyonları */}
      {taskRun.status === 'CIRCUIT_BROKEN' ? (
        <div className="space-y-2.5 rounded-lg border border-rose-500/50 bg-rose-950/35 p-3">
          <div className="flex items-start gap-2 text-xs text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>
              Devre kesici tetiklendi. Korumayı kapatarak veya limitleri artırarak görevi kaldığı
              yerden sürdürebilirsiniz.
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => applyPatch({ mode: 'disabled' })}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/50 bg-amber-500/20 px-3 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/30 disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              <span>Devre Kesiciyi Kapat ve Devam Et</span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={handleRaiseAndResume}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/50 bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/30 disabled:opacity-50"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>Limiti Artırıp Sürdür</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* Canlı Bütçe ve Tur Göstergeleri */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-slate-400">Harcanan Bütçe</span>
            <span className="font-mono font-medium text-slate-100">
              ${taskRun.spentUsd.toFixed(4)} / ${taskRun.cbConfig.maxBudgetUsd.toFixed(2)}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full transition-all ${progressBarColor(budgetRatio, !isEnabled)}`}
              style={{ width: `${Math.round(budgetRatio * 100)}%` }}
            />
          </div>
        </div>

        <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-slate-400">Tur Sayısı</span>
            <span className="font-mono font-medium text-slate-100">
              {taskRun.turnCount} / {taskRun.cbConfig.maxTurns} tur
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full transition-all ${progressBarColor(turnRatio, !isEnabled)}`}
              style={{ width: `${Math.round(turnRatio * 100)}%` }}
            />
          </div>
        </div>
      </div>

      {/* Satır İçi Düzenlenebilir Limitler */}
      <form onSubmit={handleSaveLimits} noValidate className="space-y-2.5">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="space-y-1 text-[11px] text-slate-400">
            <span>Maks. Bütçe ($)</span>
            <input
              type="number"
              step="0.1"
              min="0.1"
              value={draft.maxBudgetUsd}
              disabled={isBusy}
              onChange={(e) => setDraft((prev) => ({ ...prev, maxBudgetUsd: e.target.value }))}
              className="w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </label>

          <label className="space-y-1 text-[11px] text-slate-400">
            <span>Maks. Tur</span>
            <input
              type="number"
              step="1"
              min="1"
              value={draft.maxTurns}
              disabled={isBusy}
              onChange={(e) => setDraft((prev) => ({ ...prev, maxTurns: e.target.value }))}
              className="w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </label>

          <label className="space-y-1 text-[11px] text-slate-400">
            <span>Maks. Tartışma</span>
            <input
              type="number"
              step="1"
              min="0"
              value={draft.maxDiscussionRounds}
              disabled={isBusy}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, maxDiscussionRounds: e.target.value }))
              }
              className="w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </label>

          <label className="space-y-1 text-[11px] text-slate-400">
            <span>Maks. Aynı Hata</span>
            <input
              type="number"
              step="1"
              min="1"
              value={draft.maxIdenticalFailures}
              disabled={isBusy}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, maxIdenticalFailures: e.target.value }))
              }
              className="w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </label>
        </div>

        {validationError ? (
          <p className="text-[11px] text-rose-400" role="alert">
            {validationError}
          </p>
        ) : null}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={isBusy}
            className="rounded-md border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-100 transition hover:border-slate-600 hover:bg-slate-700 disabled:opacity-50"
          >
            Limitleri Kaydet
          </button>
        </div>
      </form>

      {safetyNotice}
    </section>
  );
}
