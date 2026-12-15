import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type {
  AgentProfile,
  AgentTokenMetricsDto,
  ApprovalRequest,
  CliBackendStatus,
  McpServerConfig,
  MessageRecord,
  NotificationSettingsDto,
  OllamaDiscoveryResult,
  PostMessageInput,
  PostMessageResponseDto,
  ProjectConfig,
  ResolveApprovalInput,
  SubtaskNode,
  TaskDiffResponseDto,
  TaskRun,
  ThreadRecord,
  TokenLedgerEntry,
  TokenMetricsSummaryDto,
  UpdateAgentInput,
  UpdateMcpServerInput,
  UpdateNotificationSettingsInput,
  UpdateProjectInput,
  UpdateTaskCircuitBreakerInput,
  WsServerEvent,
  WsToolTraceEvent,
} from '@myaioffice/shared';
import {
  ApiClientError,
  officeApi,
  type CreateAgentPayload,
  type CreateMcpServerPayload,
  type CreateProjectPayload,
  type OfficeApiClient,
} from '@/lib/api-client';
import { officeWs, type OfficeWsClient } from '@/lib/ws-client';

/** Active UI complexity mode controlling local-only learning view vs full autonomy console. */
export type UiMode = 'simple' | 'advanced';

/** Reactive state exposed by the MyAiOffice Zustand store. */
export interface OfficeState {
  projects: ProjectConfig[];
  activeProjectId: string | null;
  agents: AgentProfile[];
  mcpServers: McpServerConfig[];
  threads: ThreadRecord[];
  activeThreadId: string | null;
  messagesByThread: Record<string, MessageRecord[]>;
  streamingByAgent: Record<string, string>;
  toolTracesByTask: Record<string, WsToolTraceEvent[]>;
  tasksById: Record<string, TaskRun>;
  subtasksByTaskId: Record<string, SubtaskNode[]>;
  activeTaskId: string | null;
  approvals: ApprovalRequest[];
  metrics: TokenMetricsSummaryDto | null;
  notificationSettings: NotificationSettingsDto | null;
  cliBackends: CliBackendStatus[];
  ollamaDiscovery: OllamaDiscoveryResult | null;
  uiMode: UiMode;
  wsConnected: boolean;
  loading: boolean;
  error: string | null;
}

/** Typed store actions coordinating REST calls and live WebSocket reductions. */
export interface OfficeActions {
  initialize(): Promise<void>;
  fetchCliBackends(): Promise<void>;
  fetchOllamaModels(): Promise<void>;
  setUiMode(mode: UiMode): void;
  toggleUiMode(): void;
  selectProject(projectId: string | null): Promise<void>;
  createProject(input: CreateProjectPayload): Promise<ProjectConfig>;
  updateProject(id: string, input: UpdateProjectInput): Promise<ProjectConfig>;
  deleteProject(id: string): Promise<void>;
  createAgent(input: CreateAgentPayload): Promise<AgentProfile>;
  updateAgent(id: string, input: UpdateAgentInput): Promise<AgentProfile>;
  deleteAgent(id: string): Promise<void>;
  createMcpServer(input: CreateMcpServerPayload): Promise<McpServerConfig>;
  updateMcpServer(id: string, input: UpdateMcpServerInput): Promise<McpServerConfig>;
  deleteMcpServer(id: string): Promise<void>;
  selectThread(threadId: string): Promise<void>;
  createThread(title: string): Promise<ThreadRecord>;
  sendMessage(input: PostMessageInput): Promise<PostMessageResponseDto>;
  selectTask(taskRunId: string): Promise<void>;
  updateCircuitBreaker(
    taskRunId: string,
    patch: UpdateTaskCircuitBreakerInput,
  ): Promise<TaskRun>;
  fetchTaskDiff(taskRunId: string): Promise<TaskDiffResponseDto>;
  resolveApproval(approvalId: string, input: ResolveApprovalInput): Promise<ApprovalRequest>;
  fetchMetrics(taskRunId?: string): Promise<TokenMetricsSummaryDto | null>;
  updateNotificationSettings(
    input: UpdateNotificationSettingsInput,
  ): Promise<NotificationSettingsDto>;
  applyWsEvent(event: WsServerEvent): void;
  setWsConnected(connected: boolean): void;
  clearError(): void;
}

/** Combined Zustand store type for MyAiOffice. */
export type OfficeStore = OfficeState & OfficeActions;

/** Injectable dependencies for testing or custom client wiring. */
export interface OfficeStoreDeps {
  api?: OfficeApiClient;
  ws?: Pick<OfficeWsClient, 'subscribeProject' | 'unsubscribeProject'>;
}

const DEFAULT_THREAD_TITLE = 'Genel Sohbet';
const UI_MODE_STORAGE_KEY = 'myaioffice:uiMode';

function readInitialUiMode(): UiMode {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
      return 'advanced';
    }
    const stored = window.localStorage.getItem(UI_MODE_STORAGE_KEY);
    return stored === 'simple' || stored === 'advanced' ? stored : 'advanced';
  } catch {
    return 'advanced';
  }
}

function persistUiMode(mode: UiMode): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(UI_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage errors in restricted environments
  }
}

const TERMINAL_OR_PAUSED_TASK_STATUSES = new Set<TaskRun['status']>([
  'COMPLETED',
  'FAILED',
  'CIRCUIT_BROKEN',
  'APPROVAL_REQUIRED',
  'BLOCKED_ON_USER',
]);

function getErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return 'Beklenmeyen bir hata oluştu.';
}

function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
  const index = items.findIndex((existing) => existing.id === item.id);
  if (index === -1) {
    return [...items, item];
  }
  const next = items.slice();
  next[index] = item;
  return next;
}

function mergeById<T extends { id: string }>(base: T[], incoming: T[]): T[] {
  let next = base.slice();
  for (const item of incoming) {
    next = upsertById(next, item);
  }
  return next;
}

function mergeMessages(existing: MessageRecord[], incoming: MessageRecord[]): MessageRecord[] {
  const next = mergeById(existing, incoming);
  next.sort((a, b) => a.createdAt - b.createdAt);
  return next;
}

function mergeTaskMaps(
  fetched: Record<string, TaskRun>,
  live: Record<string, TaskRun>,
): Record<string, TaskRun> {
  const merged: Record<string, TaskRun> = { ...fetched };
  for (const [id, liveTask] of Object.entries(live)) {
    const fetchedTask = merged[id];
    if (!fetchedTask || liveTask.updatedAt >= fetchedTask.updatedAt) {
      merged[id] = liveTask;
    }
  }
  return merged;
}

function clearAgentStreams(
  streamingByAgent: Record<string, string>,
  agentIds: ReadonlyArray<string | null | undefined>,
): Record<string, string> {
  let next: Record<string, string> | null = null;
  for (const agentId of agentIds) {
    if (agentId && (next ? agentId in next : agentId in streamingByAgent)) {
      next ??= { ...streamingByAgent };
      delete next[agentId];
    }
  }
  return next ?? streamingByAgent;
}

function applyLedgerEntryToMetrics(
  current: TokenMetricsSummaryDto | null,
  projectId: string,
  entry: TokenLedgerEntry,
  agents: AgentProfile[],
): TokenMetricsSummaryDto {
  const base: TokenMetricsSummaryDto = current ?? {
    projectId,
    taskRunId: entry.taskRunId,
    totalInputTokens: 0,
    totalCachedInputTokens: 0,
    totalOutputTokens: 0,
    totalCostUsd: 0,
    cacheHitRatio: 0,
    callCount: 0,
    byAgent: [],
  };

  const totalInputTokens = base.totalInputTokens + entry.inputTokens;
  const totalCachedInputTokens = base.totalCachedInputTokens + entry.cachedInputTokens;
  const totalOutputTokens = base.totalOutputTokens + entry.outputTokens;
  const totalCostUsd = base.totalCostUsd + entry.costUsd;
  const callCount = base.callCount + 1;
  const cacheHitRatio =
    totalInputTokens > 0 ? Math.min(1, totalCachedInputTokens / totalInputTokens) : 0;

  const agentMeta = agents.find((a) => a.id === entry.agentId);
  const existingIndex = base.byAgent.findIndex((item) => item.agentId === entry.agentId);
  const byAgent: AgentTokenMetricsDto[] = base.byAgent.slice();

  if (existingIndex === -1) {
    byAgent.push({
      agentId: entry.agentId,
      agentSlug: agentMeta?.slug,
      agentName: agentMeta?.name,
      inputTokens: entry.inputTokens,
      cachedInputTokens: entry.cachedInputTokens,
      outputTokens: entry.outputTokens,
      costUsd: entry.costUsd,
      callCount: 1,
    });
  } else {
    const prev = byAgent[existingIndex]!;
    byAgent[existingIndex] = {
      ...prev,
      inputTokens: prev.inputTokens + entry.inputTokens,
      cachedInputTokens: prev.cachedInputTokens + entry.cachedInputTokens,
      outputTokens: prev.outputTokens + entry.outputTokens,
      costUsd: prev.costUsd + entry.costUsd,
      callCount: prev.callCount + 1,
    };
  }

  return {
    ...base,
    totalInputTokens,
    totalCachedInputTokens,
    totalOutputTokens,
    totalCostUsd,
    cacheHitRatio,
    callCount,
    byAgent,
  };
}

function emptyProjectScopedState(): Pick<
  OfficeState,
  | 'agents'
  | 'mcpServers'
  | 'threads'
  | 'activeThreadId'
  | 'messagesByThread'
  | 'streamingByAgent'
  | 'toolTracesByTask'
  | 'tasksById'
  | 'subtasksByTaskId'
  | 'activeTaskId'
  | 'approvals'
  | 'metrics'
> {
  return {
    agents: [],
    mcpServers: [],
    threads: [],
    activeThreadId: null,
    messagesByThread: {},
    streamingByAgent: {},
    toolTracesByTask: {},
    tasksById: {},
    subtasksByTaskId: {},
    activeTaskId: null,
    approvals: [],
    metrics: null,
  };
}

/** Creates a standalone or singleton Zustand store bound to the provided API & WS clients. */
export function createOfficeStore(deps?: OfficeStoreDeps): UseBoundStore<StoreApi<OfficeStore>> {
  const api = deps?.api ?? officeApi;
  const ws = deps?.ws ?? officeWs;
  const seenLedgerIds = new Set<string>();
  let initPromise: Promise<void> | null = null;
  let latestSelectSeq = 0;

  return create<OfficeStore>()((set, get) => ({
    projects: [],
    activeProjectId: null,
    ...emptyProjectScopedState(),
    notificationSettings: null,
    cliBackends: [],
    ollamaDiscovery: null,
    uiMode: readInitialUiMode(),
    wsConnected: false,
    loading: false,
    error: null,

    initialize() {
      if (initPromise) {
        return initPromise;
      }
      initPromise = (async () => {
        set({ loading: true, error: null });
        try {
          const [projects, notificationSettings, cliBackends, ollamaDiscovery] = await Promise.all([
            api.listProjects(),
            api.getNotificationSettings().catch(() => null),
            typeof api.listCliBackends === 'function'
              ? api.listCliBackends().catch(() => [])
              : Promise.resolve([]),
            typeof api.listOllamaModels === 'function'
              ? api.listOllamaModels().catch(() => null)
              : Promise.resolve(null),
          ]);

          const currentActiveId = get().activeProjectId;
          const nextProjectId =
            currentActiveId && projects.some((p) => p.id === currentActiveId)
              ? currentActiveId
              : (projects[0]?.id ?? null);

          set({
            projects,
            notificationSettings,
            cliBackends: Array.isArray(cliBackends) ? cliBackends : [],
            ollamaDiscovery,
          });

          await get().selectProject(nextProjectId);
        } catch (err) {
          set({ error: getErrorMessage(err), loading: false });
        } finally {
          initPromise = null;
        }
      })();
      return initPromise;
    },

    async fetchCliBackends() {
      try {
        if (typeof api.listCliBackends !== 'function') {
          set({ cliBackends: [] });
          return;
        }
        const cliBackends = await api.listCliBackends();
        set({ cliBackends: Array.isArray(cliBackends) ? cliBackends : [] });
      } catch {
        set({ cliBackends: [] });
      }
    },

    async fetchOllamaModels() {
      try {
        if (typeof api.listOllamaModels !== 'function') {
          set({ ollamaDiscovery: null });
          return;
        }
        const result = await api.listOllamaModels();
        set({ ollamaDiscovery: result });
      } catch {
        set({
          ollamaDiscovery: {
            available: false,
            baseUrl: 'http://127.0.0.1:11434',
            models: [],
          },
        });
      }
    },

    setUiMode(mode) {
      persistUiMode(mode);
      set({ uiMode: mode });
    },

    toggleUiMode() {
      const next: UiMode = get().uiMode === 'simple' ? 'advanced' : 'simple';
      persistUiMode(next);
      set({ uiMode: next });
    },

    async selectProject(projectId) {
      const selectSeq = ++latestSelectSeq;
      seenLedgerIds.clear();

      if (projectId === null) {
        ws.unsubscribeProject();
        set({
          activeProjectId: null,
          ...emptyProjectScopedState(),
          loading: false,
          error: null,
        });
        return;
      }

      set({
        activeProjectId: projectId,
        ...emptyProjectScopedState(),
        loading: true,
        error: null,
      });
      ws.subscribeProject(projectId);

      try {
        const [agents, mcpServers, initialThreads, tasks, approvals, metrics] = await Promise.all([
          api.listAgents(projectId),
          api.listMcpServers(projectId),
          api.listThreads(projectId),
          api.listTasks(projectId),
          api.listApprovals({ projectId, status: 'PENDING' }),
          api.getTokenMetrics({ projectId }).catch(() => null),
        ]);

        if (selectSeq !== latestSelectSeq) {
          return;
        }

        let threads = initialThreads;
        if (threads.length === 0) {
          const defaultThread = await api.createThread({
            projectId,
            title: DEFAULT_THREAD_TITLE,
          });
          if (selectSeq !== latestSelectSeq) {
            return;
          }
          threads = [defaultThread];
        }

        const firstThreadId = threads[0]?.id ?? null;
        const fetchedTasksById: Record<string, TaskRun> = {};
        for (const task of tasks) {
          fetchedTasksById[task.id] = task;
        }
        const sortedTasks = tasks.slice().sort((a, b) => b.updatedAt - a.updatedAt);
        const latestFetchedTaskId = sortedTasks[0]?.id ?? null;

        const [firstMessages, taskDetail] = await Promise.all([
          firstThreadId ? api.listMessages(firstThreadId) : Promise.resolve([]),
          latestFetchedTaskId ? api.getTask(latestFetchedTaskId).catch(() => null) : Promise.resolve(null),
        ]);

        if (selectSeq !== latestSelectSeq) {
          return;
        }

        if (taskDetail) {
          fetchedTasksById[taskDetail.taskRun.id] = taskDetail.taskRun;
        }

        set((state) => {
          const mergedTasksById = mergeTaskMaps(fetchedTasksById, state.tasksById);
          const mergedMessagesByThread: Record<string, MessageRecord[]> = {
            ...state.messagesByThread,
          };
          if (firstThreadId) {
            mergedMessagesByThread[firstThreadId] = mergeMessages(
              firstMessages,
              state.messagesByThread[firstThreadId] ?? [],
            );
          }

          const mergedSubtasksByTaskId: Record<string, SubtaskNode[]> = {
            ...state.subtasksByTaskId,
          };
          if (taskDetail) {
            mergedSubtasksByTaskId[taskDetail.taskRun.id] = mergeById(
              taskDetail.subtasks,
              state.subtasksByTaskId[taskDetail.taskRun.id] ?? [],
            );
          }

          const mergedActiveTaskId =
            state.activeTaskId ??
            Object.values(mergedTasksById).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ??
            null;

          return {
            agents: mergeById(agents, state.agents),
            mcpServers,
            threads,
            activeThreadId: state.activeThreadId ?? firstThreadId,
            messagesByThread: mergedMessagesByThread,
            tasksById: mergedTasksById,
            subtasksByTaskId: mergedSubtasksByTaskId,
            activeTaskId: mergedActiveTaskId,
            approvals: mergeById(approvals, state.approvals),
            metrics: metrics ?? state.metrics,
            loading: false,
          };
        });
      } catch (err) {
        if (selectSeq === latestSelectSeq) {
          set({ error: getErrorMessage(err), loading: false });
        }
      }
    },

    async createProject(input) {
      set({ error: null });
      try {
        const created = await api.createProject(input);
        set((state) => ({ projects: upsertById(state.projects, created) }));
        await get().selectProject(created.id);
        return created;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async updateProject(id, input) {
      set({ error: null });
      try {
        const updated = await api.updateProject(id, input);
        set((state) => ({ projects: upsertById(state.projects, updated) }));
        return updated;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async deleteProject(id) {
      set({ error: null });
      try {
        await api.deleteProject(id);
        const remaining = get().projects.filter((p) => p.id !== id);
        set({ projects: remaining });
        if (get().activeProjectId === id) {
          await get().selectProject(remaining[0]?.id ?? null);
        }
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async createAgent(input) {
      set({ error: null });
      try {
        const created = await api.createAgent(input);
        set((state) => ({ agents: upsertById(state.agents, created) }));
        return created;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async updateAgent(id, input) {
      set({ error: null });
      try {
        const updated = await api.updateAgent(id, input);
        set((state) => ({ agents: upsertById(state.agents, updated) }));
        return updated;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async deleteAgent(id) {
      set({ error: null });
      try {
        await api.deleteAgent(id);
        set((state) => ({ agents: state.agents.filter((a) => a.id !== id) }));
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async createMcpServer(input) {
      set({ error: null });
      try {
        const created = await api.createMcpServer(input);
        set((state) => ({ mcpServers: upsertById(state.mcpServers, created) }));
        return created;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async updateMcpServer(id, input) {
      set({ error: null });
      try {
        const updated = await api.updateMcpServer(id, input);
        set((state) => ({ mcpServers: upsertById(state.mcpServers, updated) }));
        return updated;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async deleteMcpServer(id) {
      set({ error: null });
      try {
        await api.deleteMcpServer(id);
        set((state) => ({ mcpServers: state.mcpServers.filter((s) => s.id !== id) }));
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async selectThread(threadId) {
      set({ activeThreadId: threadId, error: null });
      try {
        const fetched = await api.listMessages(threadId);
        if (!get().threads.some((t) => t.id === threadId)) {
          return;
        }
        set((state) => ({
          messagesByThread: {
            ...state.messagesByThread,
            [threadId]: mergeMessages(state.messagesByThread[threadId] ?? [], fetched),
          },
        }));
      } catch (err) {
        set({ error: getErrorMessage(err) });
      }
    },

    async createThread(title) {
      const projectId = get().activeProjectId;
      if (!projectId) {
        const err = new Error('Mesaj dizisi oluşturmak için aktif bir proje seçilmelidir.');
        set({ error: err.message });
        throw err;
      }
      set({ error: null });
      try {
        const created = await api.createThread({ projectId, title });
        set((state) => ({
          threads: upsertById(state.threads, created),
          activeThreadId: created.id,
          messagesByThread: {
            ...state.messagesByThread,
            [created.id]: state.messagesByThread[created.id] ?? [],
          },
        }));
        return created;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async sendMessage(input) {
      set({ error: null });
      try {
        let threadId = get().activeThreadId;
        if (!threadId) {
          const created = await get().createThread(DEFAULT_THREAD_TITLE);
          threadId = created.id;
        }
        const effectiveInput: PostMessageInput =
          get().uiMode === 'simple' && input.localOnly === undefined
            ? { ...input, localOnly: true }
            : input;
        const response = await api.postMessage(threadId, effectiveInput);
        set((state) => ({
          messagesByThread: {
            ...state.messagesByThread,
            [threadId]: mergeMessages(state.messagesByThread[threadId] ?? [], [response.message]),
          },
          tasksById: response.taskRun
            ? { ...state.tasksById, [response.taskRun.id]: response.taskRun }
            : state.tasksById,
          activeTaskId: response.taskRun ? response.taskRun.id : state.activeTaskId,
        }));
        return response;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async selectTask(taskRunId) {
      set({ activeTaskId: taskRunId, error: null });
      try {
        const detail = await api.getTask(taskRunId);
        if (get().activeProjectId !== detail.taskRun.projectId) {
          return;
        }
        set((state) => ({
          tasksById: { ...state.tasksById, [detail.taskRun.id]: detail.taskRun },
          subtasksByTaskId: {
            ...state.subtasksByTaskId,
            [detail.taskRun.id]: detail.subtasks,
          },
        }));
      } catch (err) {
        set({ error: getErrorMessage(err) });
      }
    },

    async updateCircuitBreaker(taskRunId, patch) {
      set({ error: null });
      try {
        const updated = await api.updateTaskCircuitBreaker(taskRunId, patch);
        set((state) => ({
          tasksById: { ...state.tasksById, [updated.id]: updated },
        }));
        return updated;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async fetchTaskDiff(taskRunId) {
      set({ error: null });
      try {
        return await api.getTaskDiff(taskRunId);
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async resolveApproval(approvalId, input) {
      set({ error: null });
      try {
        const resolved = await api.resolveApproval(approvalId, input);
        set((state) => ({
          approvals: upsertById(state.approvals, resolved),
        }));
        return resolved;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    async fetchMetrics(taskRunId) {
      const projectId = get().activeProjectId;
      if (!projectId) {
        return null;
      }
      set({ error: null });
      try {
        const summary = await api.getTokenMetrics({ projectId, taskRunId });
        if (get().activeProjectId !== projectId) {
          return null;
        }
        seenLedgerIds.clear();
        set({ metrics: summary });
        return summary;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        return null;
      }
    },

    async updateNotificationSettings(input) {
      set({ error: null });
      try {
        const updated = await api.updateNotificationSettings(input);
        set({ notificationSettings: updated });
        return updated;
      } catch (err) {
        set({ error: getErrorMessage(err) });
        throw err;
      }
    },

    applyWsEvent(event) {
      const currentState = get();
      const activeProjectId = currentState.activeProjectId;

      if (event.type === 'agent_updated') {
        if (
          activeProjectId !== null &&
          event.projectId !== activeProjectId &&
          event.projectId !== 'global'
        ) {
          return;
        }
        if (event.agent.projectId !== null && event.agent.projectId !== activeProjectId) {
          return;
        }
        set((state) => ({
          agents: upsertById(state.agents, event.agent),
        }));
        return;
      }

      if (activeProjectId === null || event.projectId !== activeProjectId) {
        return;
      }

      switch (event.type) {
        case 'token_delta': {
          set((state) => ({
            streamingByAgent: {
              ...state.streamingByAgent,
              [event.agentId]: (state.streamingByAgent[event.agentId] ?? '') + event.delta,
            },
          }));
          break;
        }

        case 'message_created':
        case 'discussion_message': {
          set((state) => ({
            messagesByThread: {
              ...state.messagesByThread,
              [event.threadId]: mergeMessages(state.messagesByThread[event.threadId] ?? [], [
                event.message,
              ]),
            },
            streamingByAgent: clearAgentStreams(state.streamingByAgent, [
              event.message.senderAgentId,
            ]),
          }));
          break;
        }

        case 'tool_trace': {
          const taskKey = event.taskRunId ?? currentState.activeTaskId ?? event.threadId;
          set((state) => {
            const existing = state.toolTracesByTask[taskKey] ?? [];
            const duplicate = existing.some(
              (trace) =>
                trace.agentId === event.agentId &&
                trace.toolName === event.toolName &&
                trace.status === event.status &&
                trace.createdAt === event.createdAt &&
                trace.summary === event.summary,
            );
            if (duplicate) {
              return state;
            }
            return {
              toolTracesByTask: {
                ...state.toolTracesByTask,
                [taskKey]: [...existing, event],
              },
            };
          });
          break;
        }

        case 'task_state_changed': {
          set((state) => {
            const shouldClear = TERMINAL_OR_PAUSED_TASK_STATUSES.has(event.taskRun.status);
            const taskSubtasks = shouldClear
              ? (state.subtasksByTaskId[event.taskRun.id] ?? [])
              : [];
            return {
              tasksById: {
                ...state.tasksById,
                [event.taskRun.id]: event.taskRun,
              },
              activeTaskId: state.activeTaskId ?? event.taskRun.id,
              streamingByAgent: shouldClear
                ? clearAgentStreams(
                    state.streamingByAgent,
                    taskSubtasks.map((sub) => sub.assignedAgentId),
                  )
                : state.streamingByAgent,
            };
          });
          break;
        }

        case 'subtask_updated': {
          set((state) => ({
            subtasksByTaskId: {
              ...state.subtasksByTaskId,
              [event.subtask.taskRunId]: upsertById(
                state.subtasksByTaskId[event.subtask.taskRunId] ?? [],
                event.subtask,
              ),
            },
            streamingByAgent:
              event.subtask.status !== 'RUNNING'
                ? clearAgentStreams(state.streamingByAgent, [event.subtask.assignedAgentId])
                : state.streamingByAgent,
          }));
          break;
        }

        case 'approval_created':
        case 'approval_resolved': {
          set((state) => ({
            approvals: upsertById(state.approvals, event.approval),
          }));
          break;
        }

        case 'cost_updated': {
          const isNewLedgerEntry = !seenLedgerIds.has(event.entry.id);
          if (isNewLedgerEntry) {
            seenLedgerIds.add(event.entry.id);
          }

          set((state) => {
            const nextMetrics = isNewLedgerEntry
              ? applyLedgerEntryToMetrics(
                  state.metrics,
                  activeProjectId,
                  event.entry,
                  state.agents,
                )
              : state.metrics;

            let nextTasksById = state.tasksById;
            if (
              event.taskRunId &&
              event.totalTaskUsd !== undefined &&
              state.tasksById[event.taskRunId]
            ) {
              nextTasksById = {
                ...state.tasksById,
                [event.taskRunId]: {
                  ...state.tasksById[event.taskRunId]!,
                  spentUsd: event.totalTaskUsd,
                },
              };
            }

            return {
              metrics: nextMetrics,
              tasksById: nextTasksById,
            };
          });
          break;
        }
      }
    },

    setWsConnected(connected) {
      set({ wsConnected: connected });
    },

    clearError() {
      set({ error: null });
    },
  }));
}

/** Primary singleton Zustand hook used across the MyAiOffice Web UI. */
export const useOfficeStore = createOfficeStore();
