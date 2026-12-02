'use client';

import { useEffect, useState } from 'react';
import type {
  ApprovalRequest,
  ResolveApprovalInput,
  TaskDiffFileStatus,
  TaskDiffResponseDto,
} from '@myaioffice/shared';
import {
  Check,
  FileCode2,
  GitBranch,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';

/** Props for the task branch unified diff viewer and approval decision modal. */
export interface DiffReviewModalProps {
  /** Controls modal visibility. */
  isOpen: boolean;
  /** Called when closing the modal via backdrop, Escape, Close button, or after resolution. */
  onClose: () => void;
  /** Optional pending approval request linked to this diff review. */
  approval?: ApprovalRequest | null;
  /** Explicit TaskRun ID; defaults to `approval.taskRunId` when omitted. */
  taskRunId?: string | null;
  /** Pre-loaded diff payload (if supplied, skips calling `fetchDiff`). */
  diffData?: TaskDiffResponseDto | null;
  /** Async loader invoked on open when `diffData` is not supplied. */
  fetchDiff?: (taskRunId: string) => Promise<TaskDiffResponseDto>;
  /** Submits approval or rejection (with optional `reviewerNote`) for `approval`. */
  onResolve?: (approvalId: string, input: ResolveApprovalInput) => void | Promise<void>;
}

const FILE_STATUS_BADGES: Record<TaskDiffFileStatus, string> = {
  added: 'border-emerald-500/40 bg-emerald-950/50 text-emerald-300',
  modified: 'border-amber-500/40 bg-amber-950/50 text-amber-300',
  deleted: 'border-rose-500/40 bg-rose-950/50 text-rose-300',
  renamed: 'border-cyan-500/40 bg-cyan-950/50 text-cyan-300',
};

function getDiffLineClass(line: string): string {
  if (line.startsWith('@@')) {
    return 'bg-cyan-950/40 text-cyan-300';
  }
  if (
    line.startsWith('diff --git') ||
    line.startsWith('index ') ||
    line.startsWith('+++') ||
    line.startsWith('---')
  ) {
    return 'bg-slate-900/90 font-semibold text-slate-300';
  }
  if (line.startsWith('+')) {
    return 'bg-emerald-950/35 text-emerald-300';
  }
  if (line.startsWith('-')) {
    return 'bg-rose-950/35 text-rose-300';
  }
  return 'text-slate-300';
}

/**
 * Modal inspecting a TaskRun's unified git diff (`taskBranch` vs `baseBranch`),
 * per-file addition/deletion stats, optional `reviewerNote`, and Approval/Reject controls.
 */
export function DiffReviewModal({
  isOpen,
  onClose,
  approval = null,
  taskRunId = null,
  diffData = null,
  fetchDiff,
  onResolve,
}: DiffReviewModalProps) {
  const effectiveTaskRunId = taskRunId ?? approval?.taskRunId ?? null;
  const [loadedDiff, setLoadedDiff] = useState<TaskDiffResponseDto | null>(diffData);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reviewerNote, setReviewerNote] = useState('');
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setReviewerNote('');
    setResolveError(null);
  }, [isOpen, approval?.id, effectiveTaskRunId]);

  useEffect(() => {
    if (diffData) {
      setLoadedDiff(diffData);
      setLoadError(null);
      setLoading(false);
      return;
    }
    if (!isOpen) {
      setLoadedDiff(null);
      setLoadError(null);
      setLoading(false);
      return;
    }
    if (!effectiveTaskRunId || !fetchDiff) {
      setLoadedDiff(null);
      return;
    }

    let cancelled = false;
    setLoadedDiff((prev) => (prev?.taskRunId === effectiveTaskRunId ? prev : null));
    setLoading(true);
    setLoadError(null);

    fetchDiff(effectiveTaskRunId)
      .then((result) => {
        if (!cancelled) {
          setLoadedDiff(result);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Diff bilgisi alınamadı.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, effectiveTaskRunId, diffData, fetchDiff]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !resolving) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, resolving, onClose]);

  if (!isOpen) {
    return null;
  }

  function handleRetryFetch() {
    if (!effectiveTaskRunId || !fetchDiff || loading) {
      return;
    }
    setLoading(true);
    setLoadError(null);
    fetchDiff(effectiveTaskRunId)
      .then((result) => setLoadedDiff(result))
      .catch((err) =>
        setLoadError(err instanceof Error ? err.message : 'Diff bilgisi alınamadı.'),
      )
      .finally(() => setLoading(false));
  }

  async function handleDecision(approved: boolean) {
    if (!approval || !onResolve || resolving) {
      return;
    }
    const trimmedNote = reviewerNote.trim();
    const payload: ResolveApprovalInput = trimmedNote
      ? { approved, reviewerNote: trimmedNote }
      : { approved };

    setResolving(true);
    setResolveError(null);
    try {
      await onResolve(approval.id, payload);
      setReviewerNote('');
      onClose();
    } catch (err) {
      setResolveError(
        err instanceof Error ? err.message : 'Onay kararı gönderilirken hata oluştu.',
      );
    } finally {
      setResolving(false);
    }
  }

  const activeDiff = diffData ?? loadedDiff;
  const diffLines = activeDiff?.diff
    ? activeDiff.diff.replace(/\r\n/g, '\n').split('\n')
    : [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="diff-review-modal-title"
    >
      <div className="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="diff-review-modal-title" className="text-sm font-semibold text-slate-100">
                Değişiklik İnceleme (Diff)
              </h2>
              {activeDiff ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                  <GitBranch className="h-3 w-3 text-indigo-400" />
                  <span>{activeDiff.taskBranch}</span>
                  <span className="text-slate-500">vs</span>
                  <span>{activeDiff.baseBranch}</span>
                </span>
              ) : null}
              {approval ? (
                <span className="rounded border border-amber-500/40 bg-amber-950/40 px-2 py-0.5 font-mono text-[11px] text-amber-200">
                  {approval.actionKind}
                </span>
              ) : null}
            </div>
            {approval?.payload.command ? (
              <p className="truncate font-mono text-[11px] text-slate-400">
                Komut: {approval.payload.command}
              </p>
            ) : null}
          </div>

          <button
            type="button"
            aria-label="Kapat"
            disabled={resolving}
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 p-1.5 text-slate-300 transition hover:bg-slate-700 hover:text-white disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-slate-300">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              <span>Git diff yükleniyor...</span>
            </div>
          ) : loadError ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-rose-500/40 bg-rose-950/25 p-6 text-center">
              <p className="text-xs text-rose-200">{loadError}</p>
              {fetchDiff && effectiveTaskRunId ? (
                <button
                  type="button"
                  onClick={handleRetryFetch}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Tekrar Dene</span>
                </button>
              ) : null}
            </div>
          ) : !activeDiff ? (
            <p className="py-8 text-center text-xs text-slate-400">
              Görüntülenecek diff verisi bulunamadı.
            </p>
          ) : (
            <div className="space-y-4">
              {/* Per-file summary */}
              {activeDiff.files.length > 0 ? (
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Değişen Dosyalar ({activeDiff.files.length})
                  </div>
                  <div className="divide-y divide-slate-800/80">
                    {activeDiff.files.map((file) => (
                      <div
                        key={file.path}
                        className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                          <span className="truncate font-mono text-slate-200">{file.path}</span>
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                              FILE_STATUS_BADGES[file.status]
                            }`}
                          >
                            {file.status}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 font-mono text-[11px]">
                          <span className="text-emerald-400">+{file.additions}</span>
                          <span className="text-rose-400">-{file.deletions}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Unified colorized diff */}
              {diffLines.length === 0 || (diffLines.length === 1 && diffLines[0] === '') ? (
                <p className="rounded-xl border border-dashed border-slate-800 bg-slate-950/60 p-4 text-center text-xs text-slate-400">
                  Bu görev dalında taban dala göre henüz dosya değişikliği bulunmuyor.
                </p>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950 font-mono text-[11px] leading-5">
                  {diffLines.map((line, index) => (
                    <div
                      key={`diff-line-${index}`}
                      className={`flex gap-3 px-3 py-0.5 whitespace-pre ${getDiffLineClass(line)}`}
                    >
                      <span className="w-8 shrink-0 select-none text-right text-slate-600">
                        {index + 1}
                      </span>
                      <span className="flex-1">{line || ' '}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer / Reviewer Controls */}
        <div className="space-y-3 border-t border-slate-800 bg-slate-900/95 px-5 py-4">
          {approval && onResolve ? (
            <>
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">İnceleme Notu</span>
                <textarea
                  rows={2}
                  value={reviewerNote}
                  disabled={resolving}
                  onChange={(e) => setReviewerNote(e.target.value)}
                  placeholder="İsteğe bağlı inceleme notu veya ajanlara geri bildirim yazın..."
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              {resolveError ? (
                <p className="text-xs text-rose-400" role="alert">
                  {resolveError}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={resolving}
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  İptal
                </button>
                <button
                  type="button"
                  disabled={resolving}
                  onClick={() => void handleDecision(false)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/50 bg-rose-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" />
                  <span>Reddet ve Geri Bildirim Gönder</span>
                </button>
                <button
                  type="button"
                  disabled={resolving}
                  onClick={() => void handleDecision(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/50 bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  <span>Onayla ve Uygula</span>
                </button>
              </div>
            </>
          ) : (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700"
              >
                Kapat
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
