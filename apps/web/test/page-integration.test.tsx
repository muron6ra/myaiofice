import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  type AgentProfile,
  type ApprovalRequest,
  type McpServerConfig,
  type MessageRecord,
  type NotificationSettingsDto,
  type ProjectConfig,
  type SubtaskNode,
  type TaskDiffResponseDto,
  type TaskRun,
  type ThreadRecord,
  type TokenMetricsSummaryDto,
  type WsServerEvent,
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
import { useOfficeStore } from '@/store/office-store';

function makeSeedData() {
  const project: ProjectConfig = {
    id: 'proj-1',
    name: 'MyAiOffice Repo',
    rootPath: 'C:\\Repos\\MyAiOffice',
    protectedBranches: ['main', 'develop'],
    projectDigest: 'Monorepo TypeScript project',
    digestCommitSha: 'abc1234',
    defaultCbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
    telegramChatId: '-100999',
    createdAt: 1_700_000_000_000,
  };

  const agents: AgentProfile[] = [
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
      systemPrompt: 'Plan DAG subtasks',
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
      systemPrompt: 'Build REST APIs',
      provider: 'openai',
      model: 'gpt-4o',
      temperature: 0.2,
      maxContextTokens: 32000,
      builtinTools: ['read_file', 'write_file', 'run_command'],
      mcpServerIds: ['mcp-1'],
      isActive: true,
    },
    {
      id: 'agent-qa',
      projectId: 'proj-1',
      slug: '@qa',
      name: 'QA Mühendisi',
      roleKind: 'specialist',
      systemPrompt: 'Verify tests',
      provider: 'google',
      model: 'gemini-2.5-flash',
      temperature: 0.1,
      maxContextTokens: 32000,
      builtinTools: ['read_file', 'run_command'],
      mcpServerIds: [],
      isActive: true,
    },
  ];

  const mcpServers: McpServerConfig[] = [
    {
      id: 'mcp-1',
      projectId: 'proj-1',
      name: 'github',
      transport: 'stdio',
      commandOrUrl: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      envKeys: ['GITHUB_TOKEN'],
      toolPolicies: {
        get_issue: 'read_only',
        create_pull_request: 'external_approval',
      },
      enabled: true,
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

  const messages: MessageRecord[] = [
    {
      id: 'msg-1',
      threadId: 'thread-1',
      taskRunId: null,
      subtaskId: null,
      senderType: 'user',
      senderAgentId: null,
      visibility: 'main_chat',
      content: 'Auth middleware ve testleri güncelle.',
      metadata: {
        route: 'ASSIGN_SPECIALIST',
        targetAgentSlug: '@backend',
        usedRouterLlm: true,
        modelLabel: 'Ucuz Model',
      },
      createdAt: 1_700_000_001_000,
    },
    {
      id: 'msg-2',
      threadId: 'thread-1',
      taskRunId: 'task-1',
      subtaskId: 'sub-1',
      senderType: 'agent',
      senderAgentId: 'agent-backend',
      visibility: 'internal_discussion',
      content: 'Token TTL değeri 15 dakika mı olmalı?',
      metadata: {
        direction: 'question',
        round: 1,
        fromAgentSlug: '@backend',
        targetAgentSlug: '@qa',
      },
      createdAt: 1_700_000_002_000,
    },
    {
      id: 'msg-3',
      threadId: 'thread-1',
      taskRunId: 'task-1',
      subtaskId: 'sub-1',
      senderType: 'agent',
      senderAgentId: 'agent-backend',
      visibility: 'main_chat',
      content: 'Auth middleware güncellendi, push için onay bekleniyor.',
      metadata: {},
      createdAt: 1_700_000_003_000,
    },
  ];

  const tasks: TaskRun[] = [
    {
      id: 'task-1',
      projectId: 'proj-1',
      threadId: 'thread-1',
      goal: 'Auth middleware ve testleri güncelle',
      status: 'APPROVAL_REQUIRED',
      taskBranch: 'ai-office/task-auth',
      baseBranch: 'main',
      workingState: {},
      cbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
      spentUsd: 0.45,
      turnCount: 8,
      createdAt: 1_700_000_001_000,
      updatedAt: 1_700_000_004_000,
    },
    {
      id: 'task-2',
      projectId: 'proj-1',
      threadId: 'thread-1',
      goal: 'Önceki sağlık kontrolü görevi',
      status: 'COMPLETED',
      taskBranch: 'ai-office/task-health',
      baseBranch: 'main',
      workingState: {},
      cbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
      spentUsd: 0.12,
      turnCount: 3,
      createdAt: 1_699_999_000_000,
      updatedAt: 1_699_999_500_000,
    },
  ];

  const subtasks: SubtaskNode[] = [
    {
      id: 'sub-1',
      taskRunId: 'task-1',
      assignedAgentId: 'agent-backend',
      title: 'JWT Middleware Güncelle',
      acceptanceCriteria: '401 ve 200 testleri geçer',
      dependsOnIds: [],
      status: 'RUNNING',
      worktreePath: 'C:\\Repos\\MyAiOffice\\.worktrees\\sub-1',
      lastErrorHash: null,
      identicalFailureCount: 0,
      resultSummary: null,
    },
    {
      id: 'sub-2',
      taskRunId: 'task-1',
      assignedAgentId: 'agent-qa',
      title: 'Entegrasyon Testlerini Koş',
      acceptanceCriteria: 'Tüm auth testleri yeşil',
      dependsOnIds: ['sub-1'],
      status: 'PENDING',
      worktreePath: null,
      lastErrorHash: null,
      identicalFailureCount: 0,
      resultSummary: null,
    },
  ];

  const approvals: ApprovalRequest[] = [
    {
      id: 'app-1',
      taskRunId: 'task-1',
      subtaskId: 'sub-1',
      agentId: 'agent-backend',
      actionKind: 'git_push',
      payload: {
        command: 'git push origin ai-office/task-auth',
        sourceBranch: 'ai-office/task-auth',
        targetBranch: 'main',
        reason: 'Dal gönderimi kullanıcı onayı gerektirir.',
      },
      status: 'PENDING',
      reviewerNote: null,
      createdAt: 1_700_000_004_000,
      resolvedAt: null,
    },
  ];

  const metrics: TokenMetricsSummaryDto = {
    projectId: 'proj-1',
    taskRunId: null,
    totalInputTokens: 12000,
    totalCachedInputTokens: 7800,
    totalOutputTokens: 1450,
    totalCostUsd: 0.0425,
    cacheHitRatio: 0.65,
    callCount: 7,
    byAgent: [],
  };

  const notificationSettings: NotificationSettingsDto = {
    telegramBotTokenConfigured: true,
    telegramChatId: '-100999',
    webhookUrl: 'https://hooks.example.com/office',
    desktopNotificationsEnabled: true,
  };

  const diffResponse: TaskDiffResponseDto = {
    taskRunId: 'task-1',
    taskBranch: 'ai-office/task-auth',
    baseBranch: 'main',
    files: [
      {
        path: 'src/auth.ts',
        additions: 14,
        deletions: 2,
        status: 'modified',
      },
    ],
    diff: [
      'diff --git a/src/auth.ts b/src/auth.ts',
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -1,3 +1,4 @@',
      '-export const ttl = 300;',
      '+export const ttl = 900;',
    ].join('\n'),
  };

  return {
    project,
    agents,
    mcpServers,
    threads,
    messages,
    tasks,
    subtasks,
    approvals,
    metrics,
    notificationSettings,
    diffResponse,
  };
}

function resetStoreToClean() {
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
    wsConnected: false,
    loading: false,
    error: null,
  });
}

function wireSeededApiMocks(seed: ReturnType<typeof makeSeedData>) {
  mockApi.listProjects.mockResolvedValue([seed.project]);
  mockApi.getNotificationSettings.mockResolvedValue(seed.notificationSettings);
  mockApi.listCliBackends.mockResolvedValue([]);
  mockApi.listAgents.mockResolvedValue(seed.agents);
  mockApi.listMcpServers.mockResolvedValue(seed.mcpServers);
  mockApi.listThreads.mockResolvedValue(seed.threads);
  mockApi.listTasks.mockResolvedValue(seed.tasks);
  mockApi.listApprovals.mockResolvedValue(seed.approvals);
  mockApi.getTokenMetrics.mockResolvedValue(seed.metrics);
  mockApi.listMessages.mockResolvedValue(seed.messages);
  mockApi.getTask.mockImplementation(async (taskRunId: string) => {
    const task = seed.tasks.find((t) => t.id === taskRunId) ?? seed.tasks[0]!;
    return {
      taskRun: task,
      subtasks: taskRunId === 'task-1' ? seed.subtasks : [],
    };
  });
  mockApi.postMessage.mockImplementation(async (threadId: string, input: { content: string }) => ({
    message: {
      id: 'msg-user-new',
      threadId,
      taskRunId: 'task-3',
      subtaskId: null,
      senderType: 'user',
      senderAgentId: null,
      visibility: 'main_chat',
      content: input.content,
      metadata: {},
      createdAt: 1_700_000_010_000,
    },
    taskRun: {
      ...seed.tasks[0]!,
      id: 'task-3',
      goal: input.content,
      status: 'ROUTING',
      updatedAt: 1_700_000_010_000,
    },
  }));
  mockApi.updateAgent.mockImplementation(async (id: string, patch: Partial<AgentProfile>) => {
    const existing = seed.agents.find((a) => a.id === id) ?? seed.agents[2]!;
    return { ...existing, ...patch };
  });
  mockApi.getTaskDiff.mockResolvedValue(seed.diffResponse);
  mockApi.resolveApproval.mockImplementation(async (id: string, input: { approved: boolean; reviewerNote?: string }) => ({
    ...seed.approvals[0]!,
    id,
    status: input.approved ? 'APPROVED' : 'REJECTED',
    reviewerNote: input.reviewerNote ?? null,
    resolvedAt: 1_700_000_020_000,
  }));
  mockApi.updateTaskCircuitBreaker.mockImplementation(async (id: string, patch) => {
    const existing = seed.tasks.find((t) => t.id === id) ?? seed.tasks[0]!;
    return {
      ...existing,
      cbConfig: { ...existing.cbConfig, ...patch },
    };
  });
  mockApi.updateNotificationSettings.mockImplementation(async (input) => ({
    ...seed.notificationSettings,
    ...input,
    telegramBotTokenConfigured:
      input.telegramBotToken === null
        ? false
        : input.telegramBotToken
          ? true
          : seed.notificationSettings.telegramBotTokenConfigured,
  }));
  mockApi.createThread.mockImplementation(async (input: { projectId: string; title: string }) => ({
    id: 'thread-new',
    projectId: input.projectId,
    title: input.title,
    rollingSummary: '',
    summarizedUpToMsgId: null,
    createdAt: 1_700_000_030_000,
  }));
  mockApi.createProject.mockImplementation(async (input: { name: string; rootPath: string }) => ({
    id: 'proj-new',
    name: input.name,
    rootPath: input.rootPath,
    protectedBranches: ['main'],
    projectDigest: '',
    digestCommitSha: null,
    defaultCbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
    telegramChatId: null,
    createdAt: 1_700_000_040_000,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  eventListeners.clear();
  connectionListeners.clear();
  resetStoreToClean();
});

afterEach(() => {
  cleanup();
});

describe('HomePage Integration', () => {
  it('renders 3-pane layout with seeded project, roster, chat, collapsible discussion, DAG, circuit breaker, approval banner, and WS lifecycle', async () => {
    const seed = makeSeedData();
    wireSeededApiMocks(seed);

    const { unmount } = render(<HomePage />);

    await waitFor(() => {
      expect(screen.getByText('Auth middleware güncellendi, push için onay bekleniyor.')).toBeTruthy();
    });

    // WebSocket lifecycle wired on mount
    expect(mockWs.onEvent).toHaveBeenCalledTimes(1);
    expect(mockWs.onConnectionChange).toHaveBeenCalledTimes(1);
    expect(mockWs.connect).toHaveBeenCalledTimes(1);
    expect(mockWs.subscribeProject).toHaveBeenCalledWith('proj-1');

    // Simulate WS connected + token_delta + message_created
    act(() => {
      for (const listener of connectionListeners) {
        listener(true);
      }
    });
    expect(screen.getByText('Canlı')).toBeTruthy();

    act(() => {
      for (const listener of eventListeners) {
        listener({
          type: 'token_delta',
          projectId: 'proj-1',
          threadId: 'thread-1',
          agentId: 'agent-qa',
          delta: 'Test raporu hazırlanıyor...',
        });
      }
    });
    expect(screen.getByText('Test raporu hazırlanıyor...')).toBeTruthy();
    expect(screen.getByLabelText(/QA Mühendisi çalışıyor/i)).toBeTruthy();

    act(() => {
      for (const listener of eventListeners) {
        listener({
          type: 'message_created',
          projectId: 'proj-1',
          threadId: 'thread-1',
          message: {
            id: 'msg-qa-done',
            threadId: 'thread-1',
            taskRunId: 'task-1',
            subtaskId: 'sub-2',
            senderType: 'agent',
            senderAgentId: 'agent-qa',
            visibility: 'main_chat',
            content: 'Test raporu tamamlandı.',
            metadata: {},
            createdAt: 1_700_000_005_000,
          },
        });
      }
    });
    expect(screen.getByText('Test raporu tamamlandı.')).toBeTruthy();
    expect(screen.queryByText('Test raporu hazırlanıyor...')).toBeNull();

    // TokenCostBar metrics
    expect(screen.getByText(/12,000/)).toBeTruthy();
    expect(screen.getByText(/65%/)).toBeTruthy();
    expect(screen.getByText('$0.0425')).toBeTruthy();

    // AgentRosterSidebar (project, thread, MCP, working status from RUNNING subtask)
    expect(screen.getAllByText('MyAiOffice Repo').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Genel Sohbet')).toBeTruthy();
    expect(screen.getByLabelText(/Backend Uzmanı çalışıyor/i)).toBeTruthy();

    // ApprovalBanner pinned above chat
    expect(screen.getByRole('region', { name: /Bekleyen Onay İstekleri/i })).toBeTruthy();
    expect(screen.getByText('git_push')).toBeTruthy();

    // UnifiedChatStream + CollapsibleDiscussionCard
    expect(screen.getByText(/Yönlendirici -> @backend \(Ucuz Model\)/i)).toBeTruthy();
    expect(screen.queryByText('Token TTL değeri 15 dakika mı olmalı?')).toBeNull();
    const discussionToggle = screen.getByRole('button', {
      name: /Ajan İç Tartışması & Araç Çağrıları \(1 adım\)/i,
    });
    fireEvent.click(discussionToggle);
    expect(screen.getByText('Token TTL değeri 15 dakika mı olmalı?')).toBeTruthy();

    // Right Console: Task switcher pills, CircuitBreakerToggle, TaskDagVisualizer
    const rightConsole = screen.getByRole('complementary', {
      name: /Otonomi, DAG ve Güvenlik Konsolu/i,
    });
    const task2Pill = within(rightConsole).getByRole('button', {
      name: /Önceki sağlık kontrolü görevi/i,
    });
    expect(task2Pill).toBeTruthy();
    expect(within(rightConsole).getByText('Koruma Açık')).toBeTruthy();
    expect(within(rightConsole).getAllByText('APPROVAL_REQUIRED').length).toBeGreaterThanOrEqual(1);
    expect(within(rightConsole).getByText('Entegrasyon Testlerini Koş')).toBeTruthy();
    expect(within(rightConsole).getByText(/\.worktrees\\sub-1/i)).toBeTruthy();

    // Switching task via pill fetches and displays selected task
    fireEvent.click(task2Pill);
    await waitFor(() => {
      expect(mockApi.getTask).toHaveBeenCalledWith('task-2');
      expect(within(rightConsole).getAllByText('COMPLETED').length).toBeGreaterThanOrEqual(2);
    });

    // Clean unmount disconnects WebSocket
    unmount();
    expect(mockWs.disconnect).toHaveBeenCalledTimes(1);
  });

  it('sends message via MentionInput and triggers sendMessage API call', async () => {
    const seed = makeSeedData();
    wireSeededApiMocks(seed);

    render(<HomePage />);

    await waitFor(() => {
      expect(screen.getByText('Auth middleware güncellendi, push için onay bekleniyor.')).toBeTruthy();
    });

    const chatSection = screen.getByRole('region', { name: /Birleşik AI Ofis Sohbeti/i });
    const textbox = within(chatSection).getByRole('textbox', {
      name: /Sohbet mesajı/i,
    }) as HTMLTextAreaElement;
    fireEvent.change(textbox, {
      target: { value: '@backend Yeni audit log endpointi yaz', selectionStart: 37 },
    });

    const sendButton = within(chatSection).getByRole('button', { name: /^Gönder$/i });
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(mockApi.postMessage).toHaveBeenCalledWith('thread-1', {
        content: '@backend Yeni audit log endpointi yaz',
        targetAgentSlug: '@backend',
      });
    });

    await waitFor(() => {
      expect(within(chatSection).getByText('@backend Yeni audit log endpointi yaz')).toBeTruthy();
      expect(textbox.value).toBe('');
    });
  });

  it('opens ModelRoleEditorModal, DiffReviewModal, NotificationSettingsModal, McpServersModal and toggles CircuitBreakerToggle', async () => {
    const seed = makeSeedData();
    wireSeededApiMocks(seed);
    mockApi.updateMcpServer.mockResolvedValue({ ...seed.mcpServers[0]!, enabled: false });

    render(<HomePage />);

    await waitFor(() => {
      expect(screen.getByText('Auth middleware güncellendi, push için onay bekleniyor.')).toBeTruthy();
    });

    const rosterAside = screen.getByText(/Çalışanlar \(4\)/i).closest('aside');
    expect(rosterAside).not.toBeNull();

    // 1. Open ModelRoleEditorModal from roster and hot-swap Backend Uzmanı
    fireEvent.click(within(rosterAside!).getByRole('button', { name: /Backend Uzmanı düzenle/i }));
    const agentDialog = screen.getByRole('dialog');
    expect(within(agentDialog).getByText(/Çalışan Düzenle \(Hot-Swap\): Backend Uzmanı/i)).toBeTruthy();

    fireEvent.change(within(agentDialog).getByLabelText(/Sağlayıcı/i), {
      target: { value: 'anthropic' },
    });
    fireEvent.change(within(agentDialog).getByLabelText(/^Model/i), {
      target: { value: 'claude-sonnet-4-20250514' },
    });
    fireEvent.click(within(agentDialog).getByRole('button', { name: /Değişiklikleri Kaydet/i }));

    await waitFor(() => {
      expect(mockApi.updateAgent).toHaveBeenCalledWith('agent-backend', {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
      });
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(
      within(rosterAside!).getAllByText('anthropic / claude-sonnet-4-20250514').length,
    ).toBeGreaterThanOrEqual(2);

    // 2. Toggle CircuitBreakerToggle
    fireEvent.click(screen.getByRole('switch', { name: /Devre Kesici Anahtarı/i }));
    await waitFor(() => {
      expect(mockApi.updateTaskCircuitBreaker).toHaveBeenCalledWith('task-1', {
        mode: 'disabled',
      });
      expect(screen.getByText('Devre Kesici Kapalı / Tam Otonom')).toBeTruthy();
    });

    // 3. Open DiffReviewModal from ApprovalBanner, inspect diff, approve with note
    fireEvent.click(screen.getByRole('button', { name: /Diff İncele/i }));
    const diffDialog = screen.getByRole('dialog');
    await waitFor(() => {
      expect(mockApi.getTaskDiff).toHaveBeenCalledWith('task-1');
      expect(within(diffDialog).getByText('src/auth.ts')).toBeTruthy();
    });
    expect(within(diffDialog).getByText(/\+export const ttl = 900;/)).toBeTruthy();

    fireEvent.change(within(diffDialog).getByLabelText(/İnceleme Notu/i), {
      target: { value: 'Değişiklikler uygun, onaylandı.' },
    });
    fireEvent.click(within(diffDialog).getByRole('button', { name: /Onayla ve Uygula/i }));

    await waitFor(() => {
      expect(mockApi.resolveApproval).toHaveBeenCalledWith('app-1', {
        approved: true,
        reviewerNote: 'Değişiklikler uygun, onaylandı.',
      });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('region', { name: /Bekleyen Onay İstekleri/i })).toBeNull();
    });

    // 4. Open NotificationSettingsModal from TokenCostBar and save
    fireEvent.click(screen.getByRole('button', { name: /Bildirim Ayarları/i }));
    const notifDialog = screen.getByRole('dialog');
    expect(within(notifDialog).getByText('Kayıtlı (Gizli)')).toBeTruthy();
    fireEvent.change(within(notifDialog).getByLabelText(/Webhook URL/i), {
      target: { value: 'https://hooks.example.com/updated' },
    });
    fireEvent.click(within(notifDialog).getByRole('button', { name: /Kaydet/i }));

    await waitFor(() => {
      expect(mockApi.updateNotificationSettings).toHaveBeenCalledWith({
        desktopNotificationsEnabled: true,
        telegramChatId: '-100999',
        webhookUrl: 'https://hooks.example.com/updated',
      });
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // 5. Open McpServersModal from roster, toggle server, and close
    fireEvent.click(within(rosterAside!).getByRole('button', { name: /MCP Sunucuları/i }));
    const mcpDialog = screen.getByRole('dialog');
    fireEvent.click(within(mcpDialog).getByRole('button', { name: /github devre dışı bırak/i }));
    await waitFor(() => {
      expect(mockApi.updateMcpServer).toHaveBeenCalledWith('mcp-1', { enabled: false });
      expect(within(mcpDialog).getByText('Pasif')).toBeTruthy();
    });
    fireEvent.click(within(mcpDialog).getByRole('button', { name: /Kapat/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows empty-state onboarding CTA when no projects exist, creates project via modal, and dismisses errors', async () => {
    const seed = makeSeedData();
    mockApi.listProjects.mockResolvedValue([]);
    mockApi.getNotificationSettings.mockResolvedValue(seed.notificationSettings);
    mockApi.listAgents.mockResolvedValue(seed.agents);
    mockApi.listMcpServers.mockResolvedValue([]);
    mockApi.listThreads.mockResolvedValue([]);
    mockApi.createThread.mockResolvedValue(seed.threads[0]);
    mockApi.listTasks.mockResolvedValue([]);
    mockApi.listApprovals.mockResolvedValue([]);
    mockApi.getTokenMetrics.mockResolvedValue(seed.metrics);
    mockApi.listMessages.mockResolvedValue([]);
    mockApi.createProject.mockResolvedValue(seed.project);

    render(<HomePage />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Yerel Proje Bağla/i })).toBeTruthy();
    });

    // Trigger and dismiss a store error banner cleanly
    act(() => {
      useOfficeStore.setState({ error: 'Daemon bağlantısı geçici olarak kesildi.' });
    });
    const alertBanner = screen.getByRole('alert');
    expect(within(alertBanner).getByText('Daemon bağlantısı geçici olarak kesildi.')).toBeTruthy();
    fireEvent.click(within(alertBanner).getByRole('button', { name: /Hatayı kapat/i }));
    expect(screen.queryByRole('alert')).toBeNull();

    // Open ProjectSwitcherModal from onboarding CTA and register a local repo
    fireEvent.click(screen.getByRole('button', { name: /Yerel Proje Bağla/i }));
    const projectDialog = screen.getByRole('dialog');
    fireEvent.change(within(projectDialog).getByLabelText(/Proje Adı/i), {
      target: { value: 'MyAiOffice Repo' },
    });
    fireEvent.change(within(projectDialog).getByLabelText(/Kök Dizin Yolu/i), {
      target: { value: 'C:\\Repos\\MyAiOffice' },
    });
    fireEvent.click(within(projectDialog).getByRole('button', { name: /Proje Oluştur/i }));

    await waitFor(() => {
      expect(mockApi.createProject).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByText('Genel Sohbet')).toBeTruthy();
    });
  });

  it('catches quick-action API errors cleanly in alert banner and lazily re-fetches null notification settings', async () => {
    const seed = makeSeedData();
    wireSeededApiMocks(seed);
    mockApi.getNotificationSettings
      .mockRejectedValueOnce(new Error('Bildirim servisi henüz hazır değil'))
      .mockResolvedValueOnce(seed.notificationSettings);
    mockApi.createThread.mockRejectedValueOnce(new Error('Sohbet oluşturulamadı (400)'));
    mockApi.updateMcpServer.mockRejectedValueOnce(new Error('MCP sunucusu güncellenemedi (500)'));
    mockApi.deleteMcpServer.mockRejectedValueOnce(new Error('MCP sunucusu silinemedi (500)'));
    mockApi.deleteProject.mockRejectedValueOnce(new Error('Proje silinemedi (409)'));
    mockApi.updateTaskCircuitBreaker.mockRejectedValueOnce(
      new Error('Devre kesici güncellenemedi (500)'),
    );

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      render(<HomePage />);

      await waitFor(() => {
        expect(screen.getByText('Auth middleware güncellendi, push için onay bekleniyor.')).toBeTruthy();
      });
      expect(useOfficeStore.getState().notificationSettings).toBeNull();

      // 1. + Yeni Sohbet failure populates alert banner without unhandled rejection
      fireEvent.click(screen.getByRole('button', { name: /\+ Yeni Sohbet/i }));
      await waitFor(() => {
        expect(within(screen.getByRole('alert')).getByText('Sohbet oluşturulamadı (400)')).toBeTruthy();
      });

      // 2. MCP toggle, edit-save & delete failures show inline modal error, preserve edit form, and populate alert banner without unhandled rejection
      const rosterAside = screen.getByText(/Çalışanlar \(4\)/i).closest('aside');
      expect(rosterAside).not.toBeNull();
      fireEvent.click(within(rosterAside!).getByRole('button', { name: /MCP Sunucuları/i }));
      const mcpDialog = screen.getByRole('dialog');

      fireEvent.click(within(mcpDialog).getByRole('button', { name: /github devre dışı bırak/i }));
      await waitFor(() => {
        expect(
          within(mcpDialog).getByRole('alert').textContent,
        ).toContain('MCP sunucusu güncellenemedi (500)');
        expect(
          screen.getAllByRole('alert').some((el) =>
            el.textContent?.includes('MCP sunucusu güncellenemedi (500)'),
          ),
        ).toBe(true);
      });

      // Edit-save failure keeps form in edit mode (does NOT call resetForm) and displays inline error
      mockApi.updateMcpServer.mockRejectedValueOnce(new Error('MCP güncelleme reddedildi (400)'));
      fireEvent.click(within(mcpDialog).getByRole('button', { name: /github düzenle/i }));
      fireEvent.click(within(mcpDialog).getByRole('button', { name: /Sunucuyu Güncelle/i }));
      await waitFor(() => {
        expect(within(mcpDialog).getByRole('alert').textContent).toContain(
          'MCP güncelleme reddedildi (400)',
        );
      });
      expect(within(mcpDialog).getByRole('button', { name: /Sunucuyu Güncelle/i })).toBeTruthy();

      fireEvent.click(within(mcpDialog).getByRole('button', { name: /github sil/i }));
      await waitFor(() => {
        expect(
          within(mcpDialog).getByRole('alert').textContent,
        ).toContain('MCP sunucusu silinemedi (500)');
      });
      fireEvent.click(within(mcpDialog).getByRole('button', { name: /Kapat/i }));

      // 3. Project delete failure shows inline modal alert and populates alert banner without unhandled rejection
      fireEvent.click(within(rosterAside!).getByRole('button', { name: /MyAiOffice Repo/i }));
      const projectDialog = screen.getByRole('dialog');
      fireEvent.click(within(projectDialog).getByRole('button', { name: /MyAiOffice Repo sil/i }));
      await waitFor(() => {
        expect(within(projectDialog).getByRole('alert').textContent).toContain(
          'Proje silinemedi (409)',
        );
        expect(
          screen.getAllByRole('alert').some((el) =>
            el.textContent?.includes('Proje silinemedi (409)'),
          ),
        ).toBe(true);
      });
      fireEvent.click(within(projectDialog).getByRole('button', { name: /Kapat/i }));

      // 4. CircuitBreakerToggle failure populates alert banner without unhandled rejection
      fireEvent.click(screen.getByRole('switch', { name: /Devre Kesici Anahtarı/i }));
      await waitFor(() => {
        expect(
          within(screen.getByRole('alert')).getByText('Devre kesici güncellenemedi (500)'),
        ).toBeTruthy();
      });

      // 5. Opening NotificationSettingsModal lazily re-fetches settings when store value is null
      fireEvent.click(screen.getByRole('button', { name: /Bildirim Ayarları/i }));
      const notifDialog = screen.getByRole('dialog');
      await waitFor(() => {
        expect(mockApi.getNotificationSettings).toHaveBeenCalledTimes(2);
        expect(within(notifDialog).getByText('Kayıtlı (Gizli)')).toBeTruthy();
      });
      fireEvent.click(within(notifDialog).getByRole('button', { name: /Kapat/i }));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('lazily fetches cliBackends when opening ModelRoleEditorModal if cliBackends is empty', async () => {
    const seed = makeSeedData();
    wireSeededApiMocks(seed);
    mockApi.listCliBackends
      .mockRejectedValueOnce(new Error('Daemon offline at boot'))
      .mockResolvedValueOnce([
        {
          backend: 'agy',
          installed: true,
          executablePath: 'C:\\Tools\\agy.exe',
          supportsResume: true,
          supportsJsonOutput: true,
        },
      ]);

    render(<HomePage />);

    await waitFor(() => {
      expect(screen.getByText('Auth middleware güncellendi, push için onay bekleniyor.')).toBeTruthy();
    });
    expect(useOfficeStore.getState().cliBackends).toEqual([]);

    const rosterAside = screen.getByText(/Çalışanlar \(4\)/i).closest('aside');
    expect(rosterAside).not.toBeNull();

    fireEvent.click(within(rosterAside!).getByRole('button', { name: /\+ Çalışan Ekle/i }));
    const agentDialog = screen.getByRole('dialog');

    await waitFor(() => {
      expect(mockApi.listCliBackends).toHaveBeenCalledTimes(2);
      expect(useOfficeStore.getState().cliBackends).toHaveLength(1);
    });

    fireEvent.change(within(agentDialog).getByLabelText(/Sağlayıcı/i), {
      target: { value: 'cli_agent' },
    });
    expect(within(agentDialog).getByText('Kurulu')).toBeTruthy();
  });
});
