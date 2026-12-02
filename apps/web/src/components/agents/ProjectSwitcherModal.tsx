'use client';

import { useEffect, useState, type FormEvent } from 'react';
import {
  CIRCUIT_BREAKER_MODES,
  CreateProjectInputSchema,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_PROTECTED_BRANCHES,
  type CircuitBreakerMode,
  type CreateProjectInput,
  type ProjectConfig,
} from '@myaioffice/shared';
import { Check, FolderGit2, Plus, Trash2, X } from 'lucide-react';

export interface ProjectSwitcherModalProps {
  isOpen: boolean;
  projects: readonly ProjectConfig[];
  activeProjectId: string | null;
  onClose: () => void;
  onSelectProject: (projectId: string) => Promise<void> | void;
  onCreateProject: (input: CreateProjectInput) => Promise<void> | void;
  onDeleteProject?: (projectId: string) => Promise<void> | void;
}

/**
 * Modal for switching active local Git repositories or registering a new project
 * with protected branch rules and default circuit-breaker thresholds.
 */
export function ProjectSwitcherModal({
  isOpen,
  projects,
  activeProjectId,
  onClose,
  onSelectProject,
  onCreateProject,
  onDeleteProject,
}: ProjectSwitcherModalProps) {
  const [name, setName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [protectedBranchesRaw, setProtectedBranchesRaw] = useState(
    DEFAULT_PROTECTED_BRANCHES.join(', '),
  );
  const [cbMode, setCbMode] = useState<CircuitBreakerMode>(
    DEFAULT_CIRCUIT_BREAKER_CONFIG.mode,
  );
  const [maxBudgetUsd, setMaxBudgetUsd] = useState(
    String(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxBudgetUsd),
  );
  const [maxTurns, setMaxTurns] = useState(
    String(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxTurns),
  );
  const [maxDiscussionRounds, setMaxDiscussionRounds] = useState(
    String(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxDiscussionRounds),
  );
  const [maxIdenticalFailures, setMaxIdenticalFailures] = useState(
    String(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxIdenticalFailures),
  );
  const [telegramChatId, setTelegramChatId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setError(null);
    setListError(null);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !busy &&
        selectingId === null &&
        deletingId === null
      ) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, busy, selectingId, deletingId, onClose]);

  if (!isOpen) {
    return null;
  }

  const handleSelectProject = async (projectId: string) => {
    if (busy || selectingId !== null || deletingId !== null) {
      return;
    }
    setError(null);
    setListError(null);
    setSelectingId(projectId);
    try {
      await onSelectProject(projectId);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Proje seçilemedi.');
    } finally {
      setSelectingId(null);
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    if (!onDeleteProject || busy || selectingId !== null || deletingId !== null) {
      return;
    }
    setError(null);
    setListError(null);
    setDeletingId(projectId);
    try {
      await onDeleteProject(projectId);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Proje silinemedi.');
    } finally {
      setDeletingId(null);
    }
  };

  const resetForm = () => {
    setName('');
    setRootPath('');
    setProtectedBranchesRaw(DEFAULT_PROTECTED_BRANCHES.join(', '));
    setCbMode(DEFAULT_CIRCUIT_BREAKER_CONFIG.mode);
    setMaxBudgetUsd(String(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxBudgetUsd));
    setMaxTurns(String(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxTurns));
    setMaxDiscussionRounds(String(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxDiscussionRounds));
    setMaxIdenticalFailures(String(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxIdenticalFailures));
    setTelegramChatId('');
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setListError(null);

    const protectedBranches = protectedBranchesRaw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const validated = CreateProjectInputSchema.safeParse({
      name: name.trim(),
      rootPath: rootPath.trim(),
      protectedBranches,
      defaultCbConfig: {
        mode: cbMode,
        maxBudgetUsd: Number(maxBudgetUsd),
        maxTurns: Number.parseInt(maxTurns, 10),
        maxDiscussionRounds: Number.parseInt(maxDiscussionRounds, 10),
        maxIdenticalFailures: Number.parseInt(maxIdenticalFailures, 10),
      },
      telegramChatId: telegramChatId.trim() || null,
    });

    if (!validated.success) {
      setError(
        validated.error.issues[0]?.message ??
          'Proje adı, kök dizin yolu ve devre kesici ayarlarını kontrol edin.',
      );
      return;
    }

    setBusy(true);
    try {
      await onCreateProject(validated.data);
      resetForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Proje oluşturulamadı.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="project-switcher-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl">
        <header className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2">
            <FolderGit2 className="h-5 w-5 text-indigo-400" aria-hidden="true" />
            <h2 id="project-switcher-title" className="text-base font-semibold text-slate-100">
              Projeler & Yerel Depo Kaydı
            </h2>
          </div>
          <button
            type="button"
            aria-label="Kapat"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {/* Existing Projects */}
          <section className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Kayıtlı Projeler ({projects.length})
            </h3>
            {listError && (
              <p
                role="alert"
                className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
              >
                {listError}
              </p>
            )}
            {projects.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-400">
                Henüz kayıtlı yerel proje yok. Aşağıdan yeni bir proje ekleyin.
              </p>
            ) : (
              <div className="space-y-2">
                {projects.map((proj) => {
                  const isActive = proj.id === activeProjectId;
                  return (
                    <div
                      key={proj.id}
                      className={`flex items-center justify-between gap-3 rounded-xl border p-3 ${
                        isActive
                          ? 'border-indigo-500/50 bg-indigo-500/10'
                          : 'border-slate-800 bg-slate-950/70'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium text-slate-100">
                            {proj.name}
                          </span>
                          {isActive && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-indigo-500/20 px-2 py-0.5 text-[10px] font-medium text-indigo-300">
                              <Check className="h-3 w-3" aria-hidden="true" />
                              Aktif
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
                          {proj.rootPath}
                        </p>
                        <div className="mt-1 flex flex-wrap gap-2 text-[10px] text-slate-500">
                          <span>Korumalı: {proj.protectedBranches.join(', ')}</span>
                          <span>
                            CB: ${proj.defaultCbConfig.maxBudgetUsd} /{' '}
                            {proj.defaultCbConfig.maxTurns} tur
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleSelectProject(proj.id)}
                          disabled={
                            isActive ||
                            busy ||
                            selectingId !== null ||
                            deletingId !== null
                          }
                          aria-busy={selectingId === proj.id}
                          className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:cursor-default disabled:opacity-50"
                        >
                          {isActive
                            ? 'Seçili'
                            : selectingId === proj.id
                              ? 'Seçiliyor...'
                              : 'Seç'}
                        </button>
                        {onDeleteProject && (
                          <button
                            type="button"
                            disabled={busy || selectingId !== null || deletingId !== null}
                            aria-busy={deletingId === proj.id}
                            aria-label={`${proj.name} sil`}
                            onClick={() => void handleDeleteProject(proj.id)}
                            className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Create New Project */}
          <form
            noValidate
            onSubmit={(e) => void handleSubmit(e)}
            className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/60 p-4"
          >
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
              <Plus className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
              Yeni Yerel Proje Kaydet
            </h3>

            {error && (
              <p
                role="alert"
                className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
              >
                {error}
              </p>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="project-name"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Proje Adı
                </label>
                <input
                  id="project-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Örn: MyAiOffice"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="project-root"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Kök Dizin Yolu
                </label>
                <input
                  id="project-root"
                  type="text"
                  value={rootPath}
                  onChange={(e) => setRootPath(e.target.value)}
                  placeholder="C:\Repos\my-project"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="project-branches"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Korumalı Dallar (virgülle ayırın)
                </label>
                <input
                  id="project-branches"
                  type="text"
                  value={protectedBranchesRaw}
                  onChange={(e) => setProtectedBranchesRaw(e.target.value)}
                  placeholder="main, master, develop"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="project-telegram"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Telegram Sohbet ID (Opsiyonel)
                </label>
                <input
                  id="project-telegram"
                  type="text"
                  value={telegramChatId}
                  onChange={(e) => setTelegramChatId(e.target.value)}
                  placeholder="Örn: -100123456"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              <div>
                <label
                  htmlFor="project-cb-mode"
                  className="mb-1 block text-[11px] font-medium text-slate-400"
                >
                  Devre Kesici
                </label>
                <select
                  id="project-cb-mode"
                  value={cbMode}
                  onChange={(e) => setCbMode(e.target.value as CircuitBreakerMode)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  {CIRCUIT_BREAKER_MODES.map((m) => (
                    <option key={m} value={m}>
                      {m === 'enabled' ? 'Açık' : 'Kapalı'}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="project-cb-budget"
                  className="mb-1 block text-[11px] font-medium text-slate-400"
                >
                  Maksimum Bütçe ($)
                </label>
                <input
                  id="project-cb-budget"
                  type="number"
                  step="any"
                  min="0.01"
                  value={maxBudgetUsd}
                  onChange={(e) => setMaxBudgetUsd(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="project-cb-turns"
                  className="mb-1 block text-[11px] font-medium text-slate-400"
                >
                  Maksimum Tur
                </label>
                <input
                  id="project-cb-turns"
                  type="number"
                  min="1"
                  value={maxTurns}
                  onChange={(e) => setMaxTurns(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="project-cb-rounds"
                  className="mb-1 block text-[11px] font-medium text-slate-400"
                >
                  Tartışma Turu
                </label>
                <input
                  id="project-cb-rounds"
                  type="number"
                  min="0"
                  value={maxDiscussionRounds}
                  onChange={(e) => setMaxDiscussionRounds(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="project-cb-failures"
                  className="mb-1 block text-[11px] font-medium text-slate-400"
                >
                  Tekrar Hata Limiti
                </label>
                <input
                  id="project-cb-failures"
                  type="number"
                  min="1"
                  value={maxIdenticalFailures}
                  onChange={(e) => setMaxIdenticalFailures(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {busy ? 'Kaydediliyor...' : 'Proje Oluştur'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
