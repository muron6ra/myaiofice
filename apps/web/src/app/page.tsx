'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  isLocalProvider,
  type ApprovalRequest,
  type AgentProfile,
  type CreateAgentInput,
  type CreateMcpServerInput,
  type CreateProjectInput,
  type PostMessageInput,
  type ResolveApprovalInput,
  type TaskRun,
  type TaskStatus,
  type UpdateAgentInput,
  type UpdateMcpServerInput,
  type UpdateNotificationSettingsInput,
  type UpdateTaskCircuitBreakerInput,
  type WsToolTraceEvent,
} from '@myaioffice/shared';
import {
  AlertCircle,
  Bell,
  FolderGit2,
  GitBranch,
  Layers,
  Loader2,
  PanelLeft,
  PanelRight,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import {
  AgentRosterSidebar,
  McpServersModal,
  ModelRoleEditorModal,
  ProjectSwitcherModal,
  SimpleLocalSetupBanner,
} from '@/components/agents';
import {
  ApprovalBanner,
  DiffReviewModal,
  NotificationSettingsModal,
} from '@/components/approvals';
import { MentionInput, UnifiedChatStream } from '@/components/chat';
import {
  AgentFlowInspector,
  CircuitBreakerToggle,
  TaskDagVisualizer,
  TokenCostBar,
} from '@/components/status';
import { officeApi } from '@/lib/api-client';
import { officeWs } from '@/lib/ws-client';
import { useOfficeStore } from '@/store/office-store';

function ensureStoreError(err: unknown, fallback: string): void {
  if (!useOfficeStore.getState().error) {
    const message =
      err instanceof Error && err.message.trim().length > 0 ? err.message : fallback;
    useOfficeStore.setState({ error: message });
  }
}

const TASK_PILL_STYLES: Record<TaskStatus, string> = {
  QUEUED: 'border-slate-700 text-slate-300',
  ROUTING: 'border-indigo-500/40 text-indigo-300',
  PLANNING: 'border-violet-500/40 text-violet-300',
  RUNNING: 'border-sky-500/40 text-sky-300',
  DISCUSSING: 'border-cyan-500/40 text-cyan-300',
  BLOCKED_ON_USER: 'border-orange-500/50 text-orange-300',
  CIRCUIT_BROKEN: 'border-rose-500/60 text-rose-300',
  APPROVAL_REQUIRED: 'border-amber-500/50 text-amber-300',
  COMPLETED: 'border-emerald-500/40 text-emerald-300',
  FAILED: 'border-rose-600/50 text-rose-300',
};

interface AutonomyConsoleProps {
  projectTasks: readonly TaskRun[];
  activeTask: TaskRun | null;
  activeSubtasks: ReturnType<typeof useOfficeStore.getState>['subtasksByTaskId'][string];
  agents: readonly AgentProfile[];
  onSelectTask: (taskRunId: string) => void | Promise<void>;
  onUpdateCircuitBreaker: (
    taskRunId: string,
    patch: UpdateTaskCircuitBreakerInput,
  ) => void | Promise<void>;
}

/** Shared right-pane console rendering multi-task switcher, CircuitBreakerToggle, and TaskDagVisualizer. */
function AutonomyConsoleContent({
  projectTasks,
  activeTask,
  activeSubtasks,
  agents,
  onSelectTask,
  onUpdateCircuitBreaker,
}: AutonomyConsoleProps) {
  return (
    <div className="space-y-4">
      {projectTasks.length > 1 ? (
        <section
          aria-label="Proje Görevleri"
          className="space-y-2 rounded-xl border border-slate-800 bg-slate-900/75 p-3"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <Layers className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
              <span>Görevler ({projectTasks.length})</span>
            </span>
            {activeTask ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] font-normal text-slate-400">
                <GitBranch className="h-3 w-3 text-slate-500" aria-hidden="true" />
                {activeTask.taskBranch}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap gap-1.5">
            {projectTasks.map((task) => {
              const selected = task.id === activeTask?.id;
              return (
                <button
                  key={task.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => void onSelectTask(task.id)}
                  title={task.goal}
                  className={`inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1 text-left text-[11px] transition ${
                    selected
                      ? 'border-indigo-500/60 bg-indigo-500/15 font-medium text-slate-100'
                      : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-700 hover:bg-slate-900'
                  }`}
                >
                  <span
                    className={`rounded border px-1 py-0.2 font-mono text-[9px] font-semibold ${
                      TASK_PILL_STYLES[task.status]
                    }`}
                  >
                    {task.status}
                  </span>
                  <span className="max-w-[170px] truncate">{task.goal}</span>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      <CircuitBreakerToggle
        taskRun={activeTask}
        subtasks={activeSubtasks}
        onUpdateCircuitBreaker={onUpdateCircuitBreaker}
      />

      <TaskDagVisualizer
        taskRun={activeTask}
        subtasks={activeSubtasks}
        agents={[...agents]}
      />
    </div>
  );
}

/** Root AI Office client page wiring WebSocket streaming, store state, 3-pane layout, and modals. */
export default function HomePage() {
  const projects = useOfficeStore((s) => s.projects);
  const activeProjectId = useOfficeStore((s) => s.activeProjectId);
  const agents = useOfficeStore((s) => s.agents);
  const mcpServers = useOfficeStore((s) => s.mcpServers);
  const threads = useOfficeStore((s) => s.threads);
  const activeThreadId = useOfficeStore((s) => s.activeThreadId);
  const messagesByThread = useOfficeStore((s) => s.messagesByThread);
  const streamingByAgent = useOfficeStore((s) => s.streamingByAgent);
  const toolTracesByTask = useOfficeStore((s) => s.toolTracesByTask);
  const tasksById = useOfficeStore((s) => s.tasksById);
  const subtasksByTaskId = useOfficeStore((s) => s.subtasksByTaskId);
  const activeTaskId = useOfficeStore((s) => s.activeTaskId);
  const approvals = useOfficeStore((s) => s.approvals);
  const metrics = useOfficeStore((s) => s.metrics);
  const notificationSettings = useOfficeStore((s) => s.notificationSettings);
  const cliBackends = useOfficeStore((s) => s.cliBackends);
  const ollamaDiscovery = useOfficeStore((s) => s.ollamaDiscovery);
  const uiMode = useOfficeStore((s) => s.uiMode);
  const wsConnected = useOfficeStore((s) => s.wsConnected);
  const loading = useOfficeStore((s) => s.loading);
  const error = useOfficeStore((s) => s.error);

  const selectProject = useOfficeStore((s) => s.selectProject);
  const createProject = useOfficeStore((s) => s.createProject);
  const deleteProject = useOfficeStore((s) => s.deleteProject);
  const createAgent = useOfficeStore((s) => s.createAgent);
  const updateAgent = useOfficeStore((s) => s.updateAgent);
  const deleteAgent = useOfficeStore((s) => s.deleteAgent);
  const createMcpServer = useOfficeStore((s) => s.createMcpServer);
  const updateMcpServer = useOfficeStore((s) => s.updateMcpServer);
  const deleteMcpServer = useOfficeStore((s) => s.deleteMcpServer);
  const selectThread = useOfficeStore((s) => s.selectThread);
  const createThread = useOfficeStore((s) => s.createThread);
  const sendMessage = useOfficeStore((s) => s.sendMessage);
  const selectTask = useOfficeStore((s) => s.selectTask);
  const updateCircuitBreaker = useOfficeStore((s) => s.updateCircuitBreaker);
  const fetchTaskDiff = useOfficeStore((s) => s.fetchTaskDiff);
  const resolveApproval = useOfficeStore((s) => s.resolveApproval);
  const updateNotificationSettings = useOfficeStore((s) => s.updateNotificationSettings);
  const fetchCliBackends = useOfficeStore((s) => s.fetchCliBackends);
  const fetchOllamaModels = useOfficeStore((s) => s.fetchOllamaModels);
  const toggleUiMode = useOfficeStore((s) => s.toggleUiMode);
  const clearError = useOfficeStore((s) => s.clearError);

  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentProfile | null>(null);
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [inspectingApproval, setInspectingApproval] = useState<ApprovalRequest | null>(null);
  const [diffTaskRunId, setDiffTaskRunId] = useState<string | null>(null);
  const [notificationModalOpen, setNotificationModalOpen] = useState(false);
  const [mobileRosterOpen, setMobileRosterOpen] = useState(false);
  const [mobileConsoleOpen, setMobileConsoleOpen] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [sendingMessage, setSendingMessage] = useState(false);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);

  useEffect(() => {
    const unsubEvent = officeWs.onEvent((event) => {
      useOfficeStore.getState().applyWsEvent(event);
    });
    const unsubConn = officeWs.onConnectionChange((connected) => {
      useOfficeStore.getState().setWsConnected(connected);
    });
    officeWs.connect();
    void useOfficeStore.getState().initialize();

    return () => {
      unsubEvent();
      unsubConn();
      officeWs.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!mobileRosterOpen && !mobileConsoleOpen) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMobileRosterOpen(false);
        setMobileConsoleOpen(false);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileRosterOpen, mobileConsoleOpen]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  const activeMessages = useMemo(
    () => (activeThreadId ? (messagesByThread[activeThreadId] ?? []) : []),
    [activeThreadId, messagesByThread],
  );

  const projectTasks = useMemo(
    () =>
      Object.values(tasksById)
        .filter((task) => !activeProjectId || task.projectId === activeProjectId)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [tasksById, activeProjectId],
  );

  const activeTask = useMemo(
    () => (activeTaskId ? (tasksById[activeTaskId] ?? null) : null) ?? projectTasks[0] ?? null,
    [activeTaskId, tasksById, projectTasks],
  );

  const activeSubtasks = useMemo(
    () => (activeTask ? (subtasksByTaskId[activeTask.id] ?? []) : []),
    [activeTask, subtasksByTaskId],
  );

  const pendingApprovals = useMemo(
    () => approvals.filter((item) => item.status === 'PENDING'),
    [approvals],
  );

  const workingAgentIds = useMemo(() => {
    const working = new Set<string>();
    for (const [agentId, text] of Object.entries(streamingByAgent)) {
      if (text.length > 0) {
        working.add(agentId);
      }
    }
    for (const subtaskList of Object.values(subtasksByTaskId)) {
      for (const node of subtaskList) {
        if (node.status === 'RUNNING') {
          working.add(node.assignedAgentId);
        }
      }
    }
    return Array.from(working);
  }, [streamingByAgent, subtasksByTaskId]);

  const activeThreadTraces = useMemo<WsToolTraceEvent[]>(() => {
    if (!activeThreadId) {
      return [];
    }
    const traces = Object.values(toolTracesByTask).flat();
    return traces.filter(
      (trace) =>
        trace.threadId === activeThreadId ||
        (activeTask !== null &&
          trace.taskRunId === activeTask.id &&
          activeTask.threadId === activeThreadId),
    );
  }, [toolTracesByTask, activeThreadId, activeTask]);

  const isSimpleMode = uiMode === 'simple';

  const localAgents = useMemo(
    () => agents.filter((agent) => isLocalProvider(agent.provider)),
    [agents],
  );

  const liveInspectingApproval = useMemo(() => {
    if (!inspectingApproval) {
      return null;
    }
    return approvals.find((item) => item.id === inspectingApproval.id) ?? inspectingApproval;
  }, [approvals, inspectingApproval]);

  const handleSendMessage = useCallback(
    async (input: PostMessageInput) => {
      setSendingMessage(true);
      try {
        await sendMessage(input);
      } finally {
        setSendingMessage(false);
      }
    },
    [sendMessage],
  );

  const handleUpdateCircuitBreaker = useCallback(
    async (taskRunId: string, patch: UpdateTaskCircuitBreakerInput) => {
      try {
        await updateCircuitBreaker(taskRunId, patch);
      } catch (err) {
        ensureStoreError(err, 'Devre kesici ayarı güncellenemedi.');
      }
    },
    [updateCircuitBreaker],
  );

  const handleResolveApproval = useCallback(
    async (approvalId: string, input: ResolveApprovalInput) => {
      setResolvingApprovalId(approvalId);
      try {
        await resolveApproval(approvalId, input);
      } finally {
        setResolvingApprovalId(null);
      }
    },
    [resolveApproval],
  );

  const handleInspectDiff = useCallback((approval: ApprovalRequest) => {
    setInspectingApproval(approval);
    setDiffTaskRunId(approval.taskRunId);
    setDiffModalOpen(true);
  }, []);

  const handleCloseDiffModal = useCallback(() => {
    setDiffModalOpen(false);
    setInspectingApproval(null);
    setDiffTaskRunId(null);
  }, []);

  const handleSelectProject = useCallback(
    async (projectId: string) => {
      await selectProject(projectId);
      setProjectModalOpen(false);
      setMobileRosterOpen(false);
    },
    [selectProject],
  );

  const handleCreateProject = useCallback(
    async (input: CreateProjectInput) => {
      await createProject(input);
      setProjectModalOpen(false);
      setMobileRosterOpen(false);
    },
    [createProject],
  );

  const handleDeleteProject = useCallback(
    async (projectId: string) => {
      try {
        await deleteProject(projectId);
      } catch (err) {
        ensureStoreError(err, 'Proje silinemedi.');
        throw err;
      }
    },
    [deleteProject],
  );

  const handleCreateThread = useCallback(
    async (title?: string) => {
      try {
        await createThread(title?.trim() || `Sohbet ${threads.length + 1}`);
        setMobileRosterOpen(false);
      } catch (err) {
        ensureStoreError(err, 'Yeni sohbet oluşturulamadı.');
      }
    },
    [createThread, threads.length],
  );

  const handleSelectThread = useCallback(
    (threadId: string) => {
      void selectThread(threadId);
      setMobileRosterOpen(false);
    },
    [selectThread],
  );

  const handleSaveAgent = useCallback(
    async (payload: CreateAgentInput | UpdateAgentInput) => {
      if (editingAgent) {
        await updateAgent(editingAgent.id, payload as UpdateAgentInput);
      } else {
        await createAgent(payload as CreateAgentInput);
      }
      setAgentModalOpen(false);
      setEditingAgent(null);
    },
    [editingAgent, updateAgent, createAgent],
  );

  const handleDeleteAgent = useCallback(
    async (agentId: string) => {
      await deleteAgent(agentId);
      setAgentModalOpen(false);
      setEditingAgent(null);
    },
    [deleteAgent],
  );

  const handleCreateMcpServer = useCallback(
    async (input: CreateMcpServerInput) => {
      await createMcpServer(input);
    },
    [createMcpServer],
  );

  const handleUpdateMcpServer = useCallback(
    async (id: string, input: UpdateMcpServerInput) => {
      try {
        await updateMcpServer(id, input);
      } catch (err) {
        ensureStoreError(err, 'MCP sunucusu güncellenemedi.');
        throw err;
      }
    },
    [updateMcpServer],
  );

  const handleDeleteMcpServer = useCallback(
    async (id: string) => {
      try {
        await deleteMcpServer(id);
      } catch (err) {
        ensureStoreError(err, 'MCP sunucusu silinemedi.');
        throw err;
      }
    },
    [deleteMcpServer],
  );

  const handleRefreshLocalEngines = useCallback(async () => {
    await Promise.all([fetchCliBackends(), fetchOllamaModels()]);
  }, [fetchCliBackends, fetchOllamaModels]);

  const handleOpenCreateAgent = useCallback(() => {
    setMobileRosterOpen(false);
    setEditingAgent(null);
    setAgentModalOpen(true);
    if (useOfficeStore.getState().cliBackends.length === 0) {
      void fetchCliBackends();
    }
    if (useOfficeStore.getState().ollamaDiscovery === null) {
      void fetchOllamaModels();
    }
  }, [fetchCliBackends, fetchOllamaModels]);

  const handleEditAgent = useCallback(
    (agent: AgentProfile) => {
      setMobileRosterOpen(false);
      setEditingAgent(agent);
      setAgentModalOpen(true);
      if (useOfficeStore.getState().cliBackends.length === 0) {
        void fetchCliBackends();
      }
      if (useOfficeStore.getState().ollamaDiscovery === null) {
        void fetchOllamaModels();
      }
    },
    [fetchCliBackends, fetchOllamaModels],
  );

  const handleOpenNotifications = useCallback(() => {
    setNotificationModalOpen(true);
    if (useOfficeStore.getState().notificationSettings === null) {
      void officeApi
        .getNotificationSettings()
        .then((settings) => {
          useOfficeStore.setState({ notificationSettings: settings });
        })
        .catch(() => {
          // Keep modal usable with default empty fields when daemon is still offline.
        });
    }
  }, []);

  const handleSaveNotificationSettings = useCallback(
    async (input: UpdateNotificationSettingsInput) => {
      await updateNotificationSettings(input);
    },
    [updateNotificationSettings],
  );

  const renderRoster = () => (
    <AgentRosterSidebar
      projects={projects}
      activeProjectId={activeProjectId}
      threads={threads}
      activeThreadId={activeThreadId}
      agents={agents}
      mcpServers={mcpServers}
      workingAgentIds={workingAgentIds}
      subtasks={activeSubtasks}
      streamingByAgent={streamingByAgent}
      simpleMode={isSimpleMode}
      cliBackends={cliBackends}
      ollamaDiscovery={ollamaDiscovery}
      onRefreshLocalEngines={() => void handleRefreshLocalEngines()}
      onOpenProjectSwitcher={() => {
        setMobileRosterOpen(false);
        setProjectModalOpen(true);
      }}
      onSelectThread={handleSelectThread}
      onCreateThread={handleCreateThread}
      onOpenMcpModal={() => {
        setMobileRosterOpen(false);
        setMcpModalOpen(true);
      }}
      onAddAgent={handleOpenCreateAgent}
      onEditAgent={handleEditAgent}
    />
  );

  return (
    <div className="flex h-screen min-h-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      {/* Top Bar */}
      <div className="shrink-0">
        <TokenCostBar
          metrics={metrics}
          wsConnected={wsConnected}
          onOpenNotifications={handleOpenNotifications}
          activeProjectName={activeProject?.name ?? null}
          uiMode={uiMode}
          onToggleUiMode={toggleUiMode}
        />

        {projects.length > 0 ? (
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/70 px-3 py-1.5 xl:hidden">
            <button
              type="button"
              aria-label="Çalışan ve Sohbet Menüsünü Aç"
              onClick={() => setMobileRosterOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-slate-700 lg:hidden"
            >
              <PanelLeft className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
              <span>Çalışanlar & Sohbetler</span>
            </button>

            <button
              type="button"
              aria-label="Otonomi ve DAG Konsolunu Aç"
              onClick={() => setMobileConsoleOpen(true)}
              className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-slate-700 xl:hidden"
            >
              <PanelRight className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              <span>{isSimpleMode ? 'Ajan Akışı' : 'Otonomi & DAG'}</span>
            </button>
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 border-b border-rose-500/40 bg-rose-950/75 px-4 py-2 text-xs text-rose-100"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="truncate">{error}</span>
            </div>
            <button
              type="button"
              aria-label="Hatayı kapat"
              onClick={clearError}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-rose-500/40 bg-rose-900/60 px-2.5 py-0.5 text-[11px] font-medium text-rose-100 transition hover:bg-rose-800"
            >
              <X className="h-3 w-3" aria-hidden="true" />
              <span>Kapat</span>
            </button>
          </div>
        ) : null}
      </div>

      {/* Main Content */}
      {loading && projects.length === 0 ? (
        <main className="flex flex-1 items-center justify-center p-6">
          <div className="flex items-center gap-3 rounded-2xl border border-slate-800 bg-slate-900/90 px-5 py-4 shadow-xl">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-400" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-slate-100">MyAiOffice Hazırlanıyor</p>
              <p className="text-xs text-slate-400">
                Yerel daemon bağlantısı kuruluyor ve projeler yükleniyor...
              </p>
            </div>
          </div>
        </main>
      ) : projects.length === 0 ? (
        <main className="flex flex-1 items-center justify-center p-6">
          <div className="w-full max-w-xl space-y-5 rounded-2xl border border-slate-800 bg-slate-900/80 p-7 text-center shadow-2xl">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-indigo-500/35 bg-indigo-500/15 text-indigo-300">
              <Sparkles className="h-6 w-6" aria-hidden="true" />
            </div>

            <div className="space-y-2">
              <h1 className="text-lg font-semibold text-slate-100">
                MyAiOffice&apos;e Hoş Geldiniz
              </h1>
              <p className="text-xs leading-relaxed text-slate-400">
                Otonom AI yazılım geliştirme ofisinizi başlatmak için yerel bir Git deposu bağlayın.
                Sistem proje bağlandığında <span className="font-mono text-indigo-300">@router</span>,{' '}
                <span className="font-mono text-indigo-300">@manager</span> ve uzman çalışanları
                otomatik olarak hazırlar.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-2.5 text-left sm:grid-cols-3">
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                <Users className="mb-1.5 h-4 w-4 text-indigo-400" aria-hidden="true" />
                <p className="text-xs font-medium text-slate-200">Tek Sohbet Ekranı</p>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  @etiket ile doğrudan atama veya akıllı model yönlendirme.
                </p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                <GitBranch className="mb-1.5 h-4 w-4 text-emerald-400" aria-hidden="true" />
                <p className="text-xs font-medium text-slate-200">İzole Dal & Worktree</p>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Korumalı dallara dokunmadan görev dalında güvenli geliştirme.
                </p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                <Bell className="mb-1.5 h-4 w-4 text-amber-400" aria-hidden="true" />
                <p className="text-xs font-medium text-slate-200">PolicyGate Onayı</p>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Push, merge ve deploy işlemleri için her zaman açık onay kapısı.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => setProjectModalOpen(true)}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-semibold text-white shadow-lg shadow-indigo-950/50 transition hover:bg-indigo-500"
              >
                <FolderGit2 className="h-4 w-4" aria-hidden="true" />
                <span>Yerel Proje Bağla</span>
              </button>

              <button
                type="button"
                onClick={handleOpenNotifications}
                className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-4 py-2.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700"
              >
                <Bell className="h-4 w-4 text-indigo-400" aria-hidden="true" />
                <span>Bildirim Ayarlarını Düzenle</span>
              </button>
            </div>
          </div>
        </main>
      ) : (
        <main className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Column: Roster & Threads */}
          <div className="hidden h-full shrink-0 lg:flex">{renderRoster()}</div>

          {/* Center Column: Unified Single Chat Screen */}
          <section
            aria-label="Birleşik AI Ofis Sohbeti"
            className="flex min-w-0 flex-1 flex-col overflow-hidden bg-slate-950"
          >
            {pendingApprovals.length > 0 ? (
              <div className="shrink-0 border-b border-slate-800/80 bg-slate-950/90 px-4 py-3">
                <ApprovalBanner
                  approvals={pendingApprovals}
                  agents={agents}
                  onResolve={handleResolveApproval}
                  onInspectDiff={handleInspectDiff}
                  resolvingId={resolvingApprovalId}
                />
              </div>
            ) : null}

            {isSimpleMode && localAgents.length === 0 ? (
              <SimpleLocalSetupBanner
                projectId={activeProjectId}
                agents={agents}
                cliBackends={cliBackends}
                ollamaDiscovery={ollamaDiscovery}
                onRefreshLocalEngines={handleRefreshLocalEngines}
                onUpdateAgent={updateAgent}
                onCreateAgent={createAgent}
                onOpenAddCustomAgent={handleOpenCreateAgent}
              />
            ) : null}

            <div className="flex min-h-0 flex-1 flex-col">
              <UnifiedChatStream
                messages={activeMessages}
                toolTraces={activeThreadTraces}
                streamingByAgent={streamingByAgent}
                agents={agents}
                tasksById={tasksById}
                activeTaskId={activeTask?.id ?? null}
                activeProjectName={activeProject?.name ?? null}
                hasActiveThread={Boolean(activeThreadId)}
                simpleMode={isSimpleMode}
                onSelectPrompt={(prompt) => setDraftText(prompt)}
              />
            </div>

            <div className="shrink-0 border-t border-slate-800/80 bg-slate-950/95 p-3 sm:p-4">
              <MentionInput
                agents={agents}
                hasActiveProject={Boolean(activeProjectId)}
                hasActiveThread={Boolean(activeThreadId)}
                defaultCircuitBreakerMode={
                  activeTask?.cbConfig.mode ?? activeProject?.defaultCbConfig.mode
                }
                simpleMode={isSimpleMode}
                isSending={sendingMessage}
                draftText={draftText}
                onDraftChange={setDraftText}
                onSend={handleSendMessage}
              />
            </div>
          </section>

          {/* Right Column: Flow Inspector (Simple) or Autonomy Console (Advanced) */}
          <aside
            aria-label={
              isSimpleMode
                ? 'Orkestratör Akışı ve Öğrenme Paneli'
                : 'Otonomi, DAG ve Güvenlik Konsolu'
            }
            className="hidden w-96 shrink-0 overflow-y-auto border-l border-slate-800 bg-slate-950/90 p-4 xl:block"
          >
            {isSimpleMode ? (
              <AgentFlowInspector
                messages={activeMessages}
                toolTraces={activeThreadTraces}
                streamingByAgent={streamingByAgent}
                agents={agents}
                activeTask={activeTask}
                activeSubtasks={activeSubtasks}
              />
            ) : (
              <AutonomyConsoleContent
                projectTasks={projectTasks}
                activeTask={activeTask}
                activeSubtasks={activeSubtasks}
                agents={agents}
                onSelectTask={selectTask}
                onUpdateCircuitBreaker={handleUpdateCircuitBreaker}
              />
            )}
          </aside>
        </main>
      )}

      {/* Mobile / Tablet Slide-over Drawers */}
      {mobileRosterOpen ? (
        <div
          className="fixed inset-0 z-40 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Çalışan ve Sohbet Menüsü"
        >
          <div
            className="fixed inset-0 bg-slate-950/75 backdrop-blur-sm"
            onClick={() => setMobileRosterOpen(false)}
          />
          <div className="relative z-10 flex h-full max-w-[85vw] bg-slate-950 shadow-2xl">
            {renderRoster()}
            <button
              type="button"
              aria-label="Menüyü Kapat"
              onClick={() => setMobileRosterOpen(false)}
              className="absolute right-2 top-2 rounded-lg border border-slate-700 bg-slate-900 p-1 text-slate-300 hover:bg-slate-800"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {mobileConsoleOpen ? (
        <div
          className="fixed inset-0 z-40 flex justify-end xl:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Otonomi ve DAG Konsolu"
        >
          <div
            className="fixed inset-0 bg-slate-950/75 backdrop-blur-sm"
            onClick={() => setMobileConsoleOpen(false)}
          />
          <div className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-slate-800 bg-slate-950 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                {isSimpleMode ? 'Orkestratör Akışı' : 'Otonomi & DAG Konsolu'}
              </span>
              <button
                type="button"
                aria-label="Konsolu Kapat"
                onClick={() => setMobileConsoleOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-900 p-1 text-slate-300 hover:bg-slate-800"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {isSimpleMode ? (
                <AgentFlowInspector
                  messages={activeMessages}
                  toolTraces={activeThreadTraces}
                  streamingByAgent={streamingByAgent}
                  agents={agents}
                  activeTask={activeTask}
                  activeSubtasks={activeSubtasks}
                />
              ) : (
                <AutonomyConsoleContent
                  projectTasks={projectTasks}
                  activeTask={activeTask}
                  activeSubtasks={activeSubtasks}
                  agents={agents}
                  onSelectTask={selectTask}
                  onUpdateCircuitBreaker={handleUpdateCircuitBreaker}
                />
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* Modals */}
      <ProjectSwitcherModal
        isOpen={projectModalOpen}
        projects={projects}
        activeProjectId={activeProjectId}
        onClose={() => setProjectModalOpen(false)}
        onSelectProject={handleSelectProject}
        onCreateProject={handleCreateProject}
        onDeleteProject={handleDeleteProject}
      />

      <ModelRoleEditorModal
        isOpen={agentModalOpen}
        agent={editingAgent}
        projectId={activeProjectId}
        mcpServers={mcpServers}
        cliBackends={cliBackends}
        localOnly={isSimpleMode}
        ollamaModels={ollamaDiscovery?.models}
        onClose={() => {
          setAgentModalOpen(false);
          setEditingAgent(null);
        }}
        onSave={handleSaveAgent}
        onDelete={handleDeleteAgent}
      />

      <McpServersModal
        isOpen={mcpModalOpen}
        mcpServers={mcpServers}
        activeProjectId={activeProjectId}
        onClose={() => setMcpModalOpen(false)}
        onCreateServer={handleCreateMcpServer}
        onUpdateServer={handleUpdateMcpServer}
        onDeleteServer={handleDeleteMcpServer}
      />

      <DiffReviewModal
        isOpen={diffModalOpen}
        onClose={handleCloseDiffModal}
        approval={liveInspectingApproval}
        taskRunId={diffTaskRunId}
        fetchDiff={fetchTaskDiff}
        onResolve={handleResolveApproval}
      />

      <NotificationSettingsModal
        isOpen={notificationModalOpen}
        onClose={() => setNotificationModalOpen(false)}
        settings={notificationSettings}
        onSave={handleSaveNotificationSettings}
      />
    </div>
  );
}
