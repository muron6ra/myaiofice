import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  type AgentProfile,
  type CliBackendStatus,
  type MessageRecord,
  type OllamaDiscoveryResult,
  type ProjectConfig,
  type SubtaskNode,
  type TaskRun,
  type ThreadRecord,
  type TokenMetricsSummaryDto,
  type WsServerEvent,
  type WsToolTraceEvent,
} from '@myaioffice/shared';

const {
  mockApi,
  mockWs,
  eventListeners,
  connectionListeners,
} = vi.hoisted(() => {
  const eventListeners = new Set<(event: WsServerEvent) => void>();
  const connectionListeners = new Set<(connected: boolean) => void>();

  const mockApi = {
    health: vi.fn(),
    listProjects: vi.fn(),
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    listAgents: vi.fn(),
    createAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(),
    listMcpServers: vi.fn(),
    createMcpServer: vi.fn(),
    updateMcpServer: vi.fn(),
    deleteMcpServer: vi.fn(),
    listThreads: vi.fn(),
    createThread: vi.fn(),
    listMessages: vi.fn(),
    postMessage: vi.fn(),
    listTasks: vi.fn(),
    getTask: vi.fn(),
    updateTaskCircuitBreaker: vi.fn(),
    getTaskDiff: vi.fn(),
    listApprovals: vi.fn(),
    resolveApproval: vi.fn(),
    getTokenMetrics: vi.fn(),
    getNotificationSettings: vi.fn(),
    updateNotificationSettings: vi.fn(),
    listCliBackends: vi.fn(),
    listOllamaModels: vi.fn(),
  };

  const mockWs = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    subscribeProject: vi.fn(),
    unsubscribeProject: vi.fn(),
    onEvent: vi.fn((listener: (event: WsServerEvent) => void) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    }),
    onConnectionChange: vi.fn((listener: (connected: boolean) => void) => {
      connectionListeners.add(listener);
      return () => {
        connectionListeners.delete(listener);
      };
    }),
    isConnected: vi.fn(() => false),
    getSubscribedProjectId: vi.fn(() => null),
  };

  return { mockApi, mockWs, eventListeners, connectionListeners };
});

vi.mock('@/lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-client')>('@/lib/api-client');
  return {
    ...actual,
    officeApi: mockApi,
  };
});

vi.mock('@/lib/ws-client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ws-client')>('@/lib/ws-client');
  return {
    ...actual,
    officeWs: mockWs,
  };
});

import HomePage from '@/app/page';
import { OfficeApiClient } from '@/lib/api-client';
import { createOfficeStore, useOfficeStore } from '@/store/office-store';
import { AgentRosterSidebar, ModelRoleEditorModal, SimpleLocalSetupBanner } from '@/components/agents';
import { AgentFlowInspector, TokenCostBar } from '@/components/status';

function makeSeed() {
  const project: ProjectConfig = {
    id: 'proj-1',
    name: 'Local Learning Repo',
    rootPath: 'C:\\Repos\\LocalRepo',
    protectedBranches: ['main'],
    projectDigest: 'TypeScript workspace',
    digestCommitSha: 'abc123',
    defaultCbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
    telegramChatId: null,
    createdAt: 1_700_000_000_000,
  };

  const cloudAgents: AgentProfile[] = [
    {
      id: 'agent-router',
      projectId: null,
      slug: '@router',
      name: 'Router',
      roleKind: 'router',
      systemPrompt: 'Route requests',
      provider: 'openai',
      model: 'gpt-4o-mini',
      temperature: 0.1,
      maxContextTokens: 4000,
      builtinTools: [],
      mcpServerIds: [],
      isActive: true,
    },
    {
      id: 'agent-manager',
      projectId: null,
      slug: '@manager',
      name: 'Yönetici',
      roleKind: 'manager',
      systemPrompt: 'Plan subtasks',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      temperature: 0.2,
      maxContextTokens: 32000,
      builtinTools: ['read_file', 'list_dir', 'ask_agent'],
      mcpServerIds: [],
      isActive: true,
    },
    {
      id: 'agent-backend',
      projectId: 'proj-1',
      slug: '@backend',
      name: 'Backend Uzmanı',
      roleKind: 'specialist',
      systemPrompt: 'Inspect backend code',
      provider: 'openai',
      model: 'gpt-4o',
      temperature: 0.2,
      maxContextTokens: 32000,
      builtinTools: ['read_file', 'write_file', 'run_command'],
      mcpServerIds: [],
      isActive: true,
    },
  ];

  const threads: ThreadRecord[] = [
    {
      id: 'thread-1',
      projectId: 'proj-1',
      title: 'Genel Sohbet',
      rollingSummary: '',
      summarizedUpToMsgId: null,
      createdAt: 1_700_000_000_000,
    },
  ];

  const metrics: TokenMetricsSummaryDto = {
    projectId: 'proj-1',
    taskRunId: null,
    totalInputTokens: 4200,
    totalCachedInputTokens: 1200,
    totalOutputTokens: 600,
    totalCostUsd: 0.0185,
    cacheHitRatio: 0.28,
    callCount: 3,
    byAgent: [],
  };

  const cliBackends: CliBackendStatus[] = [
    {
      backend: 'gemini',
      installed: true,
      executablePath: '/usr/local/bin/gemini',
      supportsResume: true,
      supportsJsonOutput: true,
    },
    {
      backend: 'codex',
      installed: false,
      executablePath: null,
      supportsResume: false,
      supportsJsonOutput: true,
    },
  ];

  const ollamaDiscovery: OllamaDiscoveryResult = {
    available: true,
    baseUrl: 'http://127.0.0.1:11434',
    models: [
      {
        name: 'qwen2.5-coder:7b',
        parameterSize: '7B',
      },
      {
        name: 'llama3.2:3b',
        parameterSize: '3B',
      },
    ],
  };

  return { project, cloudAgents, threads, metrics, cliBackends, ollamaDiscovery };
}

function resetStore() {
  useOfficeStore.setState({
    projects: [],
    activeProjectId: null,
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
    notificationSettings: null,
    cliBackends: [],
    ollamaDiscovery: null,
    uiMode: 'advanced',
    wsConnected: false,
    loading: false,
    error: null,
  });
}

const memoryStorage = new Map<string, string>();
const fallbackStorage = {
  getItem: (key: string) => memoryStorage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    memoryStorage.set(key, String(value));
  },
  removeItem: (key: string) => {
    memoryStorage.delete(key);
  },
  clear: () => {
    memoryStorage.clear();
  },
  key: (index: number) => Array.from(memoryStorage.keys())[index] ?? null,
  get length() {
    return memoryStorage.size;
  },
};

function ensureStorage(): void {
  if (typeof window !== 'undefined' && typeof window.localStorage?.getItem !== 'function') {
    Object.defineProperty(window, 'localStorage', {
      value: fallbackStorage,
      configurable: true,
      writable: true,
    });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  eventListeners.clear();
  connectionListeners.clear();
  ensureStorage();
  memoryStorage.clear();
  try {
    window.localStorage.removeItem('myaioffice:uiMode');
  } catch {
    // ignore
  }
  resetStore();
});

afterEach(() => {
  cleanup();
});

describe('Simple Mode & Local Flow Learning UI', () => {
  it('toggles between Advanced and Simple Mode in TokenCostBar and HomePage and persists to localStorage', async () => {
    const seed = makeSeed();
    mockApi.listProjects.mockResolvedValue([seed.project]);
    mockApi.getNotificationSettings.mockResolvedValue({
      telegramBotTokenConfigured: false,
      telegramChatId: null,
      webhookUrl: null,
      desktopNotificationsEnabled: true,
    });
    mockApi.listCliBackends.mockResolvedValue(seed.cliBackends);
    mockApi.listOllamaModels.mockResolvedValue(seed.ollamaDiscovery);
    mockApi.listAgents.mockResolvedValue(seed.cloudAgents);
    mockApi.listMcpServers.mockResolvedValue([]);
    mockApi.listThreads.mockResolvedValue(seed.threads);
    mockApi.listTasks.mockResolvedValue([]);
    mockApi.listApprovals.mockResolvedValue([]);
    mockApi.getTokenMetrics.mockResolvedValue(seed.metrics);
    mockApi.listMessages.mockResolvedValue([]);

    render(<HomePage />);

    await waitFor(() => {
      expect(screen.getByText('$0.0185')).toBeTruthy();
    });

    // Starts in Advanced Mode: metrics visible, toggle labeled "Basit Mod"
    const toggleBtn = screen.getByRole('button', { name: /^Basit Mod$/i });
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggleBtn);

    // Simple Mode: USD/token metrics hidden, local badge + flow inspector + setup banner shown
    expect(screen.queryByText('$0.0185')).toBeNull();
    expect(screen.getByText(/Yerel Mod • API Maliyeti Yok/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Basit Mod Açık/i }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(window.localStorage.getItem('myaioffice:uiMode')).toBe('simple');
    expect(createOfficeStore({ api: mockApi as never, ws: mockWs }).getState().uiMode).toBe('simple');
    expect(screen.getByRole('region', { name: /Yerel Ekip Kurulumu/i })).toBeTruthy();
    expect(
      screen.getByRole('complementary', { name: /Orkestratör Akışı ve Öğrenme Paneli/i }),
    ).toBeTruthy();

    // Toggle back to Advanced Mode
    fireEvent.click(screen.getByRole('button', { name: /Basit Mod Açık/i }));
    expect(screen.getByText('$0.0185')).toBeTruthy();
    expect(window.localStorage.getItem('myaioffice:uiMode')).toBe('advanced');
  });

  it('TokenCostBar hides cost pills in simple mode and keeps WS status and notifications', () => {
    const seed = makeSeed();
    const onToggle = vi.fn();
    const onOpenNotif = vi.fn();

    render(
      <TokenCostBar
        metrics={seed.metrics}
        wsConnected={true}
        onOpenNotifications={onOpenNotif}
        uiMode="simple"
        onToggleUiMode={onToggle}
      />,
    );

    expect(screen.getByText(/Yerel Mod • API Maliyeti Yok/i)).toBeTruthy();
    expect(screen.queryByText('$0.0185')).toBeNull();
    expect(screen.getByText('Canlı')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Bildirim Ayarları/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Basit Mod Açık/i }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('hides cloud agents in AgentRosterSidebar and restricts ModelRoleEditorModal to local providers in Simple Mode', () => {
    const seed = makeSeed();
    const localBackend: AgentProfile = {
      ...seed.cloudAgents[2]!,
      id: 'agent-local-1',
      slug: '@yerel',
      name: 'Yerel Uzman',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
    };

    render(
      <AgentRosterSidebar
        projects={[seed.project]}
        activeProjectId={seed.project.id}
        threads={seed.threads}
        activeThreadId={seed.threads[0]!.id}
        agents={[...seed.cloudAgents, localBackend]}
        mcpServers={[]}
        simpleMode={true}
        cliBackends={seed.cliBackends}
        ollamaDiscovery={seed.ollamaDiscovery}
        onRefreshLocalEngines={vi.fn()}
        onOpenProjectSwitcher={vi.fn()}
        onSelectThread={vi.fn()}
        onCreateThread={vi.fn()}
        onOpenMcpModal={vi.fn()}
        onAddAgent={vi.fn()}
        onEditAgent={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: /MCP Sunucuları/i })).toBeNull();
    expect(screen.getByText('Yerel Motorlar')).toBeTruthy();
    expect(screen.getByText(/Ollama: Açık \(2\)/i)).toBeTruthy();
    expect(screen.getByText('gemini')).toBeTruthy();
    expect(screen.getByText('Yerel Uzman')).toBeTruthy();
    expect(screen.queryByText('Backend Uzmanı')).toBeNull();
    expect(screen.getByText(/\+3 bulut ajan Gelişmiş Mod'da gizli/i)).toBeTruthy();

    cleanup();

    render(
      <ModelRoleEditorModal
        isOpen={true}
        agent={null}
        projectId={seed.project.id}
        mcpServers={[]}
        cliBackends={seed.cliBackends}
        localOnly={true}
        ollamaModels={seed.ollamaDiscovery.models}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />,
    );

    const providerSelect = screen.getByLabelText(/Sağlayıcı/i) as HTMLSelectElement;
    const optionValues = Array.from(providerSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(['ollama', 'cli_agent']);
    expect(screen.queryByText(/Bağlı MCP Sunucuları/i)).toBeNull();
    // Discovered Ollama model shown in quick presets
    expect(screen.getByRole('button', { name: 'qwen2.5-coder:7b' })).toBeTruthy();
  });

  it('AgentFlowInspector renders the 4 orchestrator steps from messages, active subtasks, and tool traces', () => {
    const localAgent: AgentProfile = {
      id: 'agent-local',
      projectId: 'proj-1',
      slug: '@backend',
      name: 'Yerel Backend',
      roleKind: 'specialist',
      systemPrompt: 'Solve tasks locally',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
      temperature: 0.2,
      maxContextTokens: 16000,
      builtinTools: ['read_file', 'run_command'],
      mcpServerIds: [],
      isActive: true,
    };

    const messages: MessageRecord[] = [
      {
        id: 'm-1',
        threadId: 'thread-1',
        taskRunId: 'task-1',
        subtaskId: null,
        senderType: 'user',
        senderAgentId: null,
        visibility: 'main_chat',
        content: '@backend Ana router dosyasını incele',
        metadata: {
          route: 'ASSIGN_SPECIALIST',
          targetAgentSlug: '@backend',
          usedRouterLlm: false,
        },
        createdAt: 1000,
      },
    ];

    const traces: WsToolTraceEvent[] = [
      {
        type: 'tool_trace',
        projectId: 'proj-1',
        threadId: 'thread-1',
        taskRunId: 'task-1',
        agentId: 'agent-local',
        toolName: 'read_file',
        status: 'completed',
        summary: 'Read src/router.ts',
        createdAt: 1001,
      },
      {
        type: 'tool_trace',
        projectId: 'proj-1',
        threadId: 'thread-1',
        taskRunId: 'task-1',
        agentId: 'agent-local',
        toolName: 'run_command',
        status: 'started',
        summary: 'npm test',
        createdAt: 1002,
      },
    ];

    const activeTask: TaskRun = {
      id: 'task-1',
      projectId: 'proj-1',
      threadId: 'thread-1',
      goal: 'Router incele',
      status: 'RUNNING',
      taskBranch: 'ai/task-1',
      baseBranch: 'main',
      workingState: {},
      cbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
      spentUsd: 0,
      turnCount: 1,
      createdAt: 1000,
      updatedAt: 1002,
    };

    const subtasks: SubtaskNode[] = [
      {
        id: 'sub-1',
        taskRunId: 'task-1',
        assignedAgentId: 'agent-local',
        title: 'Kod yapısını oku',
        acceptanceCriteria: 'Özet çıkar',
        dependsOnIds: [],
        status: 'RUNNING',
        worktreePath: null,
        lastErrorHash: null,
        identicalFailureCount: 0,
        resultSummary: null,
      },
    ];

    render(
      <AgentFlowInspector
        messages={messages}
        toolTraces={traces}
        streamingByAgent={{ 'agent-local': 'İnceliyorum...' }}
        agents={[localAgent]}
        activeTask={activeTask}
        activeSubtasks={subtasks}
      />,
    );

    expect(screen.getByText(/Orkestratör Akışı — Ajan Mantığı/i)).toBeTruthy();
    expect(screen.getByText(/1\. Girdi \(Kullanıcı Mesajı\)/i)).toBeTruthy();
    expect(screen.getByText(/@etiket Doğrudan Atama/i)).toBeTruthy();
    expect(screen.getByText(/2\. Yönlendirme \(@router\)/i)).toBeTruthy();
    expect(screen.getByText(/@backend Doğrudan Atandı/i)).toBeTruthy();
    expect(screen.getByText(/3\. Yerel Ajan & Araçlar/i)).toBeTruthy();
    expect(screen.getByText(/Ollama • qwen2\.5-coder:7b/i)).toBeTruthy();
    expect(screen.getByText('Dosya Okuma')).toBeTruthy();
    expect(screen.getByText('Komut Çalıştırma')).toBeTruthy();
    expect(screen.getByText(/4\. Sonuç/i)).toBeTruthy();
    expect(screen.getAllByText('Çalışıyor').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/3 Temel Komut/i)).toBeTruthy();
  });

  it('SimpleLocalSetupBanner configures existing cloud agents to local engines on 1-click setup and shows help when none detected', async () => {
    const seed = makeSeed();
    const onUpdateAgent = vi.fn().mockImplementation(async (id: string, patch) => {
      const base = seed.cloudAgents.find((a) => a.id === id)!;
      return { ...base, ...patch };
    });
    const onCreateAgent = vi.fn();

    render(
      <SimpleLocalSetupBanner
        projectId={seed.project.id}
        agents={seed.cloudAgents}
        cliBackends={seed.cliBackends}
        ollamaDiscovery={seed.ollamaDiscovery}
        onRefreshLocalEngines={vi.fn()}
        onUpdateAgent={onUpdateAgent}
        onCreateAgent={onCreateAgent}
        onOpenAddCustomAgent={vi.fn()}
      />,
    );

    // Choose gemini CLI as primary local engine
    const select = screen.getByLabelText(/Birincil Yerel Motor Seçin/i);
    fireEvent.change(select, { target: { value: 'cli:gemini' } });

    fireEvent.click(screen.getByRole('button', { name: /Tek Tıkla Yerel Ekibi Kur/i }));

    await waitFor(() => {
      expect(onUpdateAgent).toHaveBeenCalledTimes(3);
    });

    // @router gets fast Ollama since Ollama is also available; @manager and @backend get gemini CLI
    expect(onUpdateAgent).toHaveBeenCalledWith('agent-router', {
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
      cliConfig: null,
    });
    expect(onUpdateAgent).toHaveBeenCalledWith('agent-manager', {
      provider: 'cli_agent',
      model: 'gemini',
      cliConfig: {
        backend: 'gemini',
        executionMode: 'hybrid',
        extraArgs: [],
        reuseSession: true,
      },
    });
    expect(onUpdateAgent).toHaveBeenCalledWith('agent-backend', {
      provider: 'cli_agent',
      model: 'gemini',
      cliConfig: {
        backend: 'gemini',
        executionMode: 'hybrid',
        extraArgs: [],
        reuseSession: true,
      },
    });

    cleanup();

    // When neither Ollama nor CLI is detected, show friendly instructions + manual button
    const onOpenCustom = vi.fn();
    render(
      <SimpleLocalSetupBanner
        projectId={seed.project.id}
        agents={seed.cloudAgents}
        cliBackends={[]}
        ollamaDiscovery={{ available: false, baseUrl: 'http://127.0.0.1:11434', models: [] }}
        onRefreshLocalEngines={vi.fn()}
        onUpdateAgent={onUpdateAgent}
        onCreateAgent={onCreateAgent}
        onOpenAddCustomAgent={onOpenCustom}
      />,
    );

    expect(screen.getByText(/ollama serve/i)).toBeTruthy();
    expect(screen.getByText(/ollama pull qwen2\.5-coder:7b/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Manuel Yerel Ajan Ekle/i }));
    expect(onOpenCustom).toHaveBeenCalledTimes(1);
  });

  it('office-store sends localOnly: true in Simple Mode and OfficeApiClient calls GET /api/system/ollama-models', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          available: true,
          baseUrl: 'http://127.0.0.1:11434',
          models: [{ name: 'qwen2.5-coder:7b' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const apiClient = new OfficeApiClient({
      baseUrl: 'http://127.0.0.1:4310',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const discovery = await apiClient.listOllamaModels();
    expect(discovery.available).toBe(true);
    expect(discovery.models[0]?.name).toBe('qwen2.5-coder:7b');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4310/api/system/ollama-models',
      expect.objectContaining({ headers: expect.objectContaining({ Accept: 'application/json' }) }),
    );

    const postMessage = vi.fn().mockResolvedValue({
      message: {
        id: 'msg-1',
        threadId: 'thread-1',
        taskRunId: null,
        subtaskId: null,
        senderType: 'user',
        senderAgentId: null,
        visibility: 'main_chat',
        content: 'Merhaba',
        metadata: {},
        createdAt: 1000,
      },
      taskRun: null,
    });
    const listOllamaModels = vi.fn().mockResolvedValue(discovery);

    const store = createOfficeStore({
      api: {
        postMessage,
        listOllamaModels,
      } as unknown as OfficeApiClient,
      ws: mockWs,
    });

    await store.getState().fetchOllamaModels();
    expect(store.getState().ollamaDiscovery).toEqual(discovery);

    store.setState({ activeProjectId: 'proj-1', activeThreadId: 'thread-1' });
    store.getState().setUiMode('simple');
    await store.getState().sendMessage({ content: 'Merhaba yerel ekip' });

    expect(postMessage).toHaveBeenCalledWith('thread-1', {
      content: 'Merhaba yerel ekip',
      localOnly: true,
    });
  });
});
