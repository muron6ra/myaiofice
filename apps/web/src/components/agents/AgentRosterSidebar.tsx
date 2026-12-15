'use client';

import { useState } from 'react';
import {
  isLocalProvider,
  type AgentProfile,
  type CliBackendStatus,
  type McpServerConfig,
  type OllamaDiscoveryResult,
  type ProjectConfig,
  type SubtaskNode,
  type ThreadRecord,
} from '@myaioffice/shared';
import {
  Cpu,
  FolderGit2,
  MessageSquarePlus,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  UserPlus,
} from 'lucide-react';

export interface AgentRosterSidebarProps {
  projects: readonly ProjectConfig[];
  activeProjectId: string | null;
  threads: readonly ThreadRecord[];
  activeThreadId: string | null;
  agents: readonly AgentProfile[];
  mcpServers: readonly McpServerConfig[];
  workingAgentIds?: readonly string[];
  subtasks?: readonly SubtaskNode[];
  streamingByAgent?: Readonly<Record<string, string>>;
  simpleMode?: boolean;
  cliBackends?: readonly CliBackendStatus[];
  ollamaDiscovery?: OllamaDiscoveryResult | null;
  onRefreshLocalEngines?: () => void;
  onOpenProjectSwitcher: () => void;
  onSelectThread: (threadId: string) => void;
  onCreateThread: (title?: string) => void | Promise<void>;
  onOpenMcpModal: () => void;
  onAddAgent: () => void;
  onEditAgent: (agent: AgentProfile) => void;
}

const ROLE_GROUPS: ReadonlyArray<{
  roleKind: AgentProfile['roleKind'];
  label: string;
}> = [
  { roleKind: 'router', label: 'Router' },
  { roleKind: 'manager', label: 'Yönetici' },
  { roleKind: 'specialist', label: 'Uzmanlar' },
];

function formatSlug(slug: string): string {
  const trimmed = slug.trim();
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

/**
 * Left navigation sidebar displaying active project switcher, thread list,
 * MCP server summary button, and live-editable AI employee roster.
 */
export function AgentRosterSidebar({
  projects,
  activeProjectId,
  threads,
  activeThreadId,
  agents,
  mcpServers,
  workingAgentIds = [],
  subtasks = [],
  streamingByAgent = {},
  simpleMode = false,
  cliBackends = [],
  ollamaDiscovery = null,
  onRefreshLocalEngines,
  onOpenProjectSwitcher,
  onSelectThread,
  onCreateThread,
  onOpenMcpModal,
  onAddAgent,
  onEditAgent,
}: AgentRosterSidebarProps) {
  const [creatingThread, setCreatingThread] = useState(false);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const enabledMcpCount = mcpServers.filter((s) => s.enabled).length;
  const displayedAgents = simpleMode
    ? agents.filter((agent) => isLocalProvider(agent.provider))
    : agents;
  const hiddenCloudCount = simpleMode ? agents.length - displayedAgents.length : 0;
  const installedClis = cliBackends.filter((b) => b.installed);
  const ollamaModelCount = ollamaDiscovery?.models.length ?? 0;

  const handleCreateThread = async () => {
    if (!activeProjectId || creatingThread) {
      return;
    }
    setCreatingThread(true);
    try {
      await onCreateThread(`Sohbet ${threads.length + 1}`);
    } catch {
      // Handled by parent/store error state so quick-action clicks never leak unhandled rejections.
    } finally {
      setCreatingThread(false);
    }
  };

  const workingSet = new Set<string>(workingAgentIds);
  for (const sub of subtasks) {
    if (sub.status === 'RUNNING') {
      workingSet.add(sub.assignedAgentId);
    }
  }
  for (const [agentId, streamText] of Object.entries(streamingByAgent)) {
    if (streamText.length > 0) {
      workingSet.add(agentId);
    }
  }

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col border-r border-slate-800 bg-slate-950/90">
      {/* Project & MCP Header */}
      <div className="space-y-2 border-b border-slate-800 p-3">
        <button
          type="button"
          onClick={onOpenProjectSwitcher}
          className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-left transition-colors hover:border-indigo-500/40 hover:bg-slate-800/80"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-indigo-400" aria-hidden="true" />
              <span className="truncate">
                {activeProject ? activeProject.name : 'Proje Seç / Ekle'}
              </span>
            </div>
            <p className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
              {activeProject ? activeProject.rootPath : 'Yerel depo bağlı değil'}
            </p>
          </div>
          <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
            Değiştir
          </span>
        </button>

        {simpleMode ? (
          <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-900/70 p-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                <Cpu className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                <span>Yerel Motorlar</span>
              </span>
              {onRefreshLocalEngines ? (
                <button
                  type="button"
                  aria-label="Yerel Motorları Yenile"
                  onClick={onRefreshLocalEngines}
                  className="rounded-md border border-slate-800 bg-slate-950 p-1 text-slate-400 transition hover:border-slate-700 hover:text-slate-200"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
              <span
                className={`rounded-full border px-2 py-0.5 font-medium ${
                  ollamaDiscovery?.available
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                    : 'border-slate-800 bg-slate-950 text-slate-400'
                }`}
              >
                Ollama: {ollamaDiscovery?.available ? `Açık (${ollamaModelCount})` : 'Kapalı'}
              </span>

              {installedClis.length > 0 ? (
                installedClis.map((cli) => (
                  <span
                    key={cli.backend}
                    className="rounded-full border border-indigo-500/35 bg-indigo-500/10 px-2 py-0.5 font-mono text-indigo-300"
                  >
                    {cli.backend}
                  </span>
                ))
              ) : (
                <span className="rounded-full border border-slate-800 bg-slate-950 px-2 py-0.5 text-slate-500">
                  CLI yok
                </span>
              )}
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={onOpenMcpModal}
            className="flex w-full items-center justify-between rounded-xl border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs text-slate-200 transition-colors hover:border-slate-700 hover:bg-slate-800"
          >
            <span className="flex items-center gap-2">
              <Plug className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              <span>MCP Sunucuları</span>
            </span>
            <span className="rounded-full border border-slate-700 bg-slate-950 px-2 py-0.5 font-mono text-[11px] text-slate-300">
              {enabledMcpCount}/{mcpServers.length}
            </span>
          </button>
        )}
      </div>

      {/* Threads */}
      <div className="border-b border-slate-800 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Sohbetler
          </span>
          <button
            type="button"
            disabled={!activeProjectId || creatingThread}
            aria-busy={creatingThread}
            onClick={() => void handleCreateThread()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2 py-1 text-[11px] font-medium text-indigo-300 transition-colors hover:border-indigo-500/40 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <MessageSquarePlus className="h-3 w-3" aria-hidden="true" />
            <span>+ Yeni Sohbet</span>
          </button>
        </div>

        <div className="max-h-36 space-y-1 overflow-y-auto">
          {threads.length === 0 ? (
            <p className="px-1 py-1.5 text-[11px] text-slate-500">
              Henüz sohbet yok.
            </p>
          ) : (
            threads.map((thread) => {
              const selected = thread.id === activeThreadId;
              return (
                <button
                  key={thread.id}
                  type="button"
                  onClick={() => onSelectThread(thread.id)}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                    selected
                      ? 'border border-indigo-500/40 bg-indigo-500/15 font-medium text-slate-100'
                      : 'text-slate-300 hover:bg-slate-900'
                  }`}
                >
                  <span className="truncate">{thread.title}</span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Employee Roster */}
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Çalışanlar ({displayedAgents.length})
          </span>
          <button
            type="button"
            onClick={onAddAgent}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2 py-1 text-[11px] font-medium text-emerald-300 transition-colors hover:border-emerald-500/40 hover:bg-slate-800"
          >
            <UserPlus className="h-3 w-3" aria-hidden="true" />
            <span>+ Çalışan Ekle</span>
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto pr-0.5">
          {ROLE_GROUPS.map((group) => {
            const groupAgents = displayedAgents.filter((a) => a.roleKind === group.roleKind);
            if (groupAgents.length === 0) {
              return null;
            }
            return (
              <section key={group.roleKind} className="space-y-1.5">
                <h3 className="px-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {group.label}
                </h3>
                <div className="space-y-1.5">
                  {groupAgents.map((agent) => {
                    const isWorking = workingSet.has(agent.id);
                    const dotAria = isWorking
                      ? `${agent.name} çalışıyor`
                      : agent.isActive
                        ? `${agent.name} hazır`
                        : `${agent.name} pasif`;

                    return (
                      <div
                        key={agent.id}
                        className={`group flex items-start justify-between gap-2 rounded-xl border p-2.5 transition-colors ${
                          agent.isActive
                            ? 'border-slate-800/90 bg-slate-900/75 hover:border-slate-700'
                            : 'border-slate-900 bg-slate-950/60 opacity-60'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span
                              role="status"
                              aria-label={dotAria}
                              title={dotAria}
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                isWorking
                                  ? 'animate-pulse bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]'
                                  : agent.isActive
                                    ? 'bg-emerald-500/70'
                                    : 'bg-slate-600'
                              }`}
                            />
                            <span className="truncate text-xs font-medium text-slate-100">
                              {agent.name}
                            </span>
                            <span className="font-mono text-[10px] text-indigo-300">
                              {formatSlug(agent.slug)}
                            </span>
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-4">
                            <span className="truncate rounded border border-slate-800 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                              {agent.provider} / {agent.model}
                            </span>
                            {!agent.isActive && (
                              <span className="rounded bg-slate-800 px-1 py-0.5 text-[9px] text-slate-400">
                                Pasif
                              </span>
                            )}
                          </div>
                        </div>

                        <button
                          type="button"
                          aria-label={`${agent.name} düzenle`}
                          onClick={() => onEditAgent(agent)}
                          className="shrink-0 rounded-lg border border-transparent p-1.5 text-slate-400 transition-colors hover:border-slate-700 hover:bg-slate-800 hover:text-slate-100"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}

          {displayedAgents.length === 0 && (
            <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center">
              <p className="text-xs text-slate-400">
                {simpleMode ? 'Henüz tanımlı yerel çalışan yok.' : 'Henüz tanımlı çalışan yok.'}
              </p>
              <button
                type="button"
                onClick={onAddAgent}
                className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-indigo-300 hover:text-indigo-200"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                İlk çalışanı ekle
              </button>
            </div>
          )}

          {hiddenCloudCount > 0 && (
            <p className="rounded-lg border border-slate-800/80 bg-slate-900/40 px-2.5 py-1.5 text-center text-[11px] text-slate-500">
              +{hiddenCloudCount} bulut ajan Gelişmiş Mod&apos;da gizli
            </p>
          )}
        </div>
      </div>
    </aside>
  );
}
