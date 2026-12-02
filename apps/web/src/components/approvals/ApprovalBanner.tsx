'use client';

import { useState } from 'react';
import type {
  AgentProfile,
  ApprovalActionKind,
  ApprovalRequest,
  ResolveApprovalInput,
} from '@myaioffice/shared';
import { Bot, Check, FileDiff, ShieldAlert, Terminal, X } from 'lucide-react';

/** Props for the high-visibility PolicyGate approval queue banner. */
export interface ApprovalBannerProps {
  /** All approvals in scope; automatically filters to `PENDING` items. */
  approvals: ApprovalRequest[];
  /** Optional list of agents used to resolve requesting agent @slug labels. */
  agents?: AgentProfile[];
  /** Approves or rejects a specific queued request. */
  onResolve: (approvalId: string, input: ResolveApprovalInput) => void | Promise<void>;
  /** Opens DiffReviewModal for the selected approval's TaskRun. */
  onInspectDiff: (approval: ApprovalRequest) => void;
  /** Optional external approval ID currently resolving. */
  resolvingId?: string | null;
}

const ACTION_KIND_LABELS: Record<ApprovalActionKind, string> = {
  git_push: 'Git Push',
  git_merge: 'Ana Dala Merge',
  deploy: 'Deploy İşlemi',
  external_mcp: 'Harici MCP Aracı',
  env_access: 'Ortam Değişkeni Erişimi',
  destructive_cmd: 'Yıkıcı Kabuk Komutu',
};

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * High-visibility PolicyGate banner alerting the user whenever external
 * side-effect actions (`git_push`, `git_merge`, `deploy`, `external_mcp`,
 * `env_access`, `destructive_cmd`) await explicit approval.
 */
export function ApprovalBanner({
  approvals,
  agents = [],
  onResolve,
  onInspectDiff,
  resolvingId = null,
}: ApprovalBannerProps) {
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [resolveError, setResolveError] = useState<string | null>(null);
  const pendingApprovals = approvals.filter((item) => item.status === 'PENDING');

  if (pendingApprovals.length === 0) {
    return null;
  }

  const agentById = new Map<string, AgentProfile>(agents.map((a) => [a.id, a]));

  function handleQuickResolve(approvalId: string, approved: boolean) {
    if (busyIds[approvalId] || resolvingId === approvalId) {
      return;
    }
    setResolveError(null);
    try {
      const result = onResolve(approvalId, { approved });
      if (isPromiseLike(result)) {
        setBusyIds((prev) => ({ ...prev, [approvalId]: true }));
        void Promise.resolve(result)
          .catch((err) => {
            setResolveError(
              err instanceof Error ? err.message : 'Onay işlemi tamamlanamadı.',
            );
          })
          .finally(() => {
            setBusyIds((prev) => {
              const next = { ...prev };
              delete next[approvalId];
              return next;
            });
          });
      }
    } catch (err) {
      setResolveError(err instanceof Error ? err.message : 'Onay işlemi tamamlanamadı.');
    }
  }

  return (
    <section
      role="region"
      aria-label="Bekleyen Onay İstekleri"
      className="space-y-3 rounded-xl border border-amber-500/50 bg-amber-950/30 p-3.5 shadow-lg shadow-amber-950/20"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
          <span className="text-xs font-semibold text-amber-100">
            PolicyGate Onay Kapısı — {pendingApprovals.length} Onay Bekliyor
          </span>
        </div>
        <span className="text-[11px] text-amber-200/80">
          Onay verilene kadar ilgili yan etkili işlem duraklatılır.
        </span>
      </div>

      <div className="space-y-2.5">
        {pendingApprovals.map((approval) => {
          const agent = agentById.get(approval.agentId);
          const agentLabel = agent ? `@${agent.slug.replace(/^@/, '')}` : approval.agentId;
          const isItemBusy = Boolean(busyIds[approval.id]) || resolvingId === approval.id;
          const { command, toolName, sourceBranch, targetBranch, reason, diffSummary } =
            approval.payload;

          return (
            <div
              key={approval.id}
              className="flex flex-col justify-between gap-3 rounded-lg border border-amber-500/35 bg-slate-950/85 p-3 lg:flex-row lg:items-center"
            >
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-md border border-rose-500/45 bg-rose-950/60 px-2 py-0.5 font-mono text-[11px] font-semibold text-rose-200">
                    {approval.actionKind}
                  </span>
                  <span className="text-xs font-medium text-amber-100">
                    {ACTION_KIND_LABELS[approval.actionKind]}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-indigo-200">
                    <Bot className="h-3 w-3 text-indigo-400" />
                    <span>{agentLabel}</span>
                  </span>
                  {sourceBranch && targetBranch ? (
                    <span className="font-mono text-[11px] text-slate-400">
                      {sourceBranch} → {targetBranch}
                    </span>
                  ) : null}
                </div>

                {command ? (
                  <div className="flex items-center gap-1.5 rounded border border-slate-800 bg-slate-900 px-2.5 py-1 font-mono text-[11px] text-slate-200">
                    <Terminal className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <code className="truncate">{command}</code>
                  </div>
                ) : null}

                {toolName ? (
                  <div className="text-[11px] text-slate-300">
                    MCP Aracı: <code className="font-mono text-amber-200">{toolName}</code>
                  </div>
                ) : null}

                {reason || diffSummary ? (
                  <p className="text-[11px] text-slate-300">{reason ?? diffSummary}</p>
                ) : null}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isItemBusy}
                  onClick={() => onInspectDiff(approval)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 transition hover:border-slate-600 hover:bg-slate-700 disabled:opacity-50"
                >
                  <FileDiff className="h-3.5 w-3.5 text-cyan-400" />
                  <span>Diff İncele</span>
                </button>

                <button
                  type="button"
                  disabled={isItemBusy}
                  onClick={() => handleQuickResolve(approval.id, true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/50 bg-emerald-600/90 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  <span>Onayla</span>
                </button>

                <button
                  type="button"
                  disabled={isItemBusy}
                  onClick={() => handleQuickResolve(approval.id, false)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/50 bg-rose-600/90 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" />
                  <span>Reddet</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {resolveError ? (
        <p className="text-xs text-rose-300" role="alert">
          {resolveError}
        </p>
      ) : null}
    </section>
  );
}
