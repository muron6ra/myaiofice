import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentProfile,
  ApprovalRequest,
  CliBackendStatus,
  McpServerConfig,
  MessageRecord,
  NotificationSettingsDto,
  ProjectConfig,
  SubtaskNode,
  TaskDiffResponseDto,
  TaskRun,
  ThreadRecord,
  TokenMetricsSummaryDto,
  WsServerEvent,
} from '@myaioffice/shared';
import { DEFAULT_CIRCUIT_BREAKER_CONFIG } from '@myaioffice/shared';
import { ApiClientError, OfficeApiClient } from '@/lib/api-client';
import { OfficeWsClient, type WebSocketLike } from '@/lib/ws-client';
import { createOfficeStore } from '@/store/office-store';

function makeProject(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    id: 'proj-1',
    name: 'Test Project',
    rootPath: 'C:/repos/test',
    protectedBranches: ['main', 'master', 'develop'],
    projectDigest: '',
    digestCommitSha: null,
    defaultCbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
    telegramChatId: null,
    createdAt: 1000,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: 'agent-1',
    projectId: 'proj-1',
    slug: 'backend',
    name: 'Backend Uzmanı',
    roleKind: 'specialist',
    systemPrompt: 'Write clean APIs.',
    provider: 'openai',
    model: 'gpt-4.1',
    temperature: 0.2,
    maxContextTokens: 16000,
    builtinTools: ['read_file'],
    mcpServerIds: [],
    isActive: true,
    ...overrides,
  };
}

function makeMcp(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'mcp-1',
    projectId: 'proj-1',
    name: 'filesystem',
    transport: 'stdio',
    commandOrUrl: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem'],
    envKeys: [],
    toolPolicies: { read_file: 'read_only' },
    enabled: true,
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: 'thread-1',
    projectId: 'proj-1',
    title: 'Genel Sohbet',
    rollingSummary: '',
    summarizedUpToMsgId: null,
    createdAt: 1000,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: 'msg-1',
    threadId: 'thread-1',
    taskRunId: null,
    subtaskId: null,
    senderType: 'user',
    senderAgentId: null,
    visibility: 'main_chat',
    content: 'Merhaba ekip',
    metadata: {},
    createdAt: 1001,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRun> = {}): TaskRun {
  return {
    id: 'task-1',
    projectId: 'proj-1',
    threadId: 'thread-1',
    goal: 'Build feature X',
    status: 'RUNNING',
    taskBranch: 'ai/task-1',
    baseBranch: 'main',
    workingState: {},
    cbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
    spentUsd: 0.12,
    turnCount: 3,
    createdAt: 1000,
    updatedAt: 1005,
    ...overrides,
  };
}

function makeSubtask(overrides: Partial<SubtaskNode> = {}): SubtaskNode {
  return {
    id: 'sub-1',
    taskRunId: 'task-1',
    assignedAgentId: 'agent-1',
    title: 'Create endpoint',
    acceptanceCriteria: 'Returns 200',
    dependsOnIds: [],
    status: 'RUNNING',
    worktreePath: null,
    lastErrorHash: null,
    identicalFailureCount: 0,
    resultSummary: null,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'app-1',
    taskRunId: 'task-1',
    subtaskId: 'sub-1',
    agentId: 'agent-1',
    actionKind: 'git_push',
    payload: { command: 'git push origin ai/task-1', targetBranch: 'ai/task-1' },
    status: 'PENDING',
    reviewerNote: null,
    createdAt: 1010,
    resolvedAt: null,
    ...overrides,
  };
}

function makeMetrics(overrides: Partial<TokenMetricsSummaryDto> = {}): TokenMetricsSummaryDto {
  return {
    projectId: 'proj-1',
    taskRunId: null,
    totalInputTokens: 1000,
    totalCachedInputTokens: 400,
    totalOutputTokens: 250,
    totalCostUsd: 0.05,
    cacheHitRatio: 0.4,
    callCount: 2,
    byAgent: [
      {
        agentId: 'agent-1',
        agentSlug: 'backend',
        agentName: 'Backend Uzmanı',
        inputTokens: 1000,
        cachedInputTokens: 400,
        outputTokens: 250,
        costUsd: 0.05,
        callCount: 2,
      },
    ],
    ...overrides,
  };
}

class MockWebSocket implements WebSocketLike {
  static instances: MockWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
  }

  triggerOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  triggerMessage(payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.onmessage?.({ data });
  }

  triggerClose(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

describe('OfficeApiClient', () => {
  it('calls canonical REST endpoints with expected methods, query params, and bodies', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const responses: Record<string, { status: number; body?: unknown }> = {
      'GET /api/health': { status: 200, body: { status: 'ok', version: '0.1.0', uptimeMs: 42 } },
      'GET /api/projects': { status: 200, body: [makeProject()] },
      'POST /api/projects': { status: 201, body: makeProject({ id: 'proj-new' }) },
      'PATCH /api/projects/proj-1': { status: 200, body: makeProject({ name: 'Renamed' }) },
      'DELETE /api/projects/proj-1': { status: 204 },
      'GET /api/agents?projectId=proj-1': { status: 200, body: [makeAgent()] },
      'POST /api/agents': { status: 201, body: makeAgent() },
      'PATCH /api/agents/agent-1': { status: 200, body: makeAgent({ model: 'claude-3-7-sonnet' }) },
      'DELETE /api/agents/agent-1': { status: 204 },
      'GET /api/mcp-servers?projectId=proj-1': { status: 200, body: [makeMcp()] },
      'POST /api/mcp-servers': { status: 201, body: makeMcp() },
      'PATCH /api/mcp-servers/mcp-1': { status: 200, body: makeMcp({ enabled: false }) },
      'DELETE /api/mcp-servers/mcp-1': { status: 204 },
      'GET /api/threads?projectId=proj-1': { status: 200, body: [makeThread()] },
      'POST /api/threads': { status: 201, body: makeThread() },
      'GET /api/threads/thread-1/messages?visibility=main_chat&limit=50&afterMessageId=msg-0': {
        status: 200,
        body: [makeMessage()],
      },
      'POST /api/threads/thread-1/messages': {
        status: 201,
        body: { message: makeMessage(), taskRun: makeTask() },
      },
      'GET /api/tasks?projectId=proj-1': { status: 200, body: [makeTask()] },
      'GET /api/tasks/task-1': { status: 200, body: { taskRun: makeTask(), subtasks: [makeSubtask()] } },
      'PATCH /api/tasks/task-1/circuit-breaker': {
        status: 200,
        body: makeTask({ cbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG, mode: 'disabled' } }),
      },
      'GET /api/tasks/task-1/diff': {
        status: 200,
        body: {
          taskRunId: 'task-1',
          taskBranch: 'ai/task-1',
          baseBranch: 'main',
          diff: '+line',
          files: [{ path: 'src/a.ts', additions: 1, deletions: 0, status: 'modified' }],
        } satisfies TaskDiffResponseDto,
      },
      'GET /api/approvals?projectId=proj-1&status=PENDING': {
        status: 200,
        body: [makeApproval()],
      },
      'POST /api/approvals/app-1/resolve': {
        status: 200,
        body: makeApproval({ status: 'APPROVED', resolvedAt: 2000 }),
      },
      'GET /api/metrics/tokens?projectId=proj-1&taskRunId=task-1': {
        status: 200,
        body: makeMetrics({ taskRunId: 'task-1' }),
      },
      'GET /api/settings/notifications': {
        status: 200,
        body: {
          telegramBotTokenConfigured: false,
          telegramChatId: null,
          webhookUrl: null,
          desktopNotificationsEnabled: true,
        } satisfies NotificationSettingsDto,
      },
      'PATCH /api/settings/notifications': {
        status: 200,
        body: {
          telegramBotTokenConfigured: true,
          telegramChatId: '12345',
          webhookUrl: null,
          desktopNotificationsEnabled: true,
        } satisfies NotificationSettingsDto,
      },
      'GET /api/system/cli-backends': {
        status: 200,
        body: [
          {
            backend: 'agy',
            installed: true,
            executablePath: 'C:/tools/agy.cmd',
            supportsResume: true,
            supportsJsonOutput: true,
          },
          {
            backend: 'gemini',
            installed: false,
            executablePath: null,
            supportsResume: true,
            supportsJsonOutput: true,
          },
        ] satisfies CliBackendStatus[],
      },
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const fullUrl = String(input);
      const urlObj = new URL(fullUrl);
      const key = `${init?.method ?? 'GET'} ${urlObj.pathname}${urlObj.search}`;
      calls.push({
        url: fullUrl,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const entry = responses[key];
      if (!entry) {
        return new Response(JSON.stringify({ error: `Unexpected request: ${key}` }), { status: 404 });
      }
      if (entry.status === 204) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify(entry.body), {
        status: entry.status,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const client = new OfficeApiClient({ baseUrl: 'http://127.0.0.1:4310/', fetch: mockFetch });

    expect((await client.health()).status).toBe('ok');
    expect(await client.listProjects()).toHaveLength(1);
    expect((await client.createProject({ name: 'New', rootPath: 'C:/new' })).id).toBe('proj-new');
    expect((await client.updateProject('proj-1', { name: 'Renamed' })).name).toBe('Renamed');
    await expect(client.deleteProject('proj-1')).resolves.toBeUndefined();

    expect(await client.listAgents('proj-1')).toHaveLength(1);
    await client.createAgent({
      slug: 'backend',
      name: 'Backend',
      roleKind: 'specialist',
      systemPrompt: 'sys',
      provider: 'openai',
      model: 'gpt-4.1',
    });
    await client.updateAgent('agent-1', { model: 'claude-3-7-sonnet' });
    await client.deleteAgent('agent-1');

    expect(await client.listMcpServers('proj-1')).toHaveLength(1);
    await client.createMcpServer({ name: 'fs', transport: 'stdio', commandOrUrl: 'npx' });
    await client.updateMcpServer('mcp-1', { enabled: false });
    await client.deleteMcpServer('mcp-1');

    expect(await client.listThreads('proj-1')).toHaveLength(1);
    await client.createThread({ projectId: 'proj-1', title: 'Yeni' });
    await client.listMessages('thread-1', {
      visibility: 'main_chat',
      limit: 50,
      afterMessageId: 'msg-0',
    });
    const posted = await client.postMessage('thread-1', { content: 'Selam' });
    expect(posted.taskRun?.id).toBe('task-1');

    expect(await client.listTasks('proj-1')).toHaveLength(1);
    expect((await client.getTask('task-1')).subtasks).toHaveLength(1);
    expect((await client.updateTaskCircuitBreaker('task-1', { mode: 'disabled' })).cbConfig.mode).toBe(
      'disabled',
    );
    expect((await client.getTaskDiff('task-1')).files[0]?.path).toBe('src/a.ts');

    expect(await client.listApprovals({ projectId: 'proj-1', status: 'PENDING' })).toHaveLength(1);
    expect((await client.resolveApproval('app-1', { approved: true })).status).toBe('APPROVED');

    expect((await client.getTokenMetrics({ projectId: 'proj-1', taskRunId: 'task-1' })).callCount).toBe(2);
    expect((await client.getNotificationSettings()).desktopNotificationsEnabled).toBe(true);
    expect(
      (await client.updateNotificationSettings({ telegramBotToken: 'tok', telegramChatId: '12345' }))
        .telegramBotTokenConfigured,
    ).toBe(true);
    const cliBackends = await client.listCliBackends();
    expect(cliBackends).toHaveLength(2);
    expect(cliBackends[0]?.installed).toBe(true);

    expect(calls).toHaveLength(27);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4310/api/health');
  });

  it('throws ApiClientError with status, message, and details on non-2xx responses', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: 'Validation failed',
          details: { field: 'rootPath' },
        }),
        { status: 400, statusText: 'Bad Request' },
      );

    const client = new OfficeApiClient({ baseUrl: 'http://127.0.0.1:4310', fetch: mockFetch });

    await expect(client.createProject({ name: 'X', rootPath: '' })).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 400,
      message: 'Validation failed',
      details: { field: 'rootPath' },
    });

    const plainTextClient = new OfficeApiClient({
      fetch: async () => new Response('Server unavailable', { status: 503 }),
    });
    try {
      await plainTextClient.health();
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiClientError);
      expect((err as ApiClientError).status).toBe(503);
      expect((err as ApiClientError).message).toBe('Server unavailable');
    }

    const structuredMsgClient = new OfficeApiClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: 'Conflict',
            message: 'Project with this rootPath already exists',
          }),
          { status: 409, statusText: 'Conflict' },
        ),
    });
    await expect(
      structuredMsgClient.createProject({ name: 'Dup', rootPath: 'C:/dup' }),
    ).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 409,
      message: 'Project with this rootPath already exists',
    });
  });
});

describe('OfficeWsClient', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('subscribes on open, switches project subscriptions, parses WsServerEvent, and tolerates pong', () => {
    const events: WsServerEvent[] = [];
    const connectionStates: boolean[] = [];
    const pongs: Array<number | undefined> = [];

    const wsClient = new OfficeWsClient({
      url: 'ws://127.0.0.1:4310/ws',
      WebSocketImpl: MockWebSocket,
      onEvent: (ev) => events.push(ev),
      onConnectionChange: (connected) => connectionStates.push(connected),
      onPong: (ts) => pongs.push(ts),
    });

    // Subscribing before open queues subscription for onopen
    wsClient.subscribeProject('proj-1');
    wsClient.connect();

    const sock = MockWebSocket.instances[0]!;
    expect(sock.url).toBe('ws://127.0.0.1:4310/ws');

    sock.triggerOpen();
    expect(connectionStates).toEqual([true]);
    expect(sock.sent.map((s) => JSON.parse(s))).toEqual([
      { type: 'subscribe_project', projectId: 'proj-1' },
    ]);

    // Switching projects unsubscribes previous and subscribes new
    wsClient.subscribeProject('proj-2');
    expect(sock.sent.slice(1).map((s) => JSON.parse(s))).toEqual([
      { type: 'unsubscribe_project', projectId: 'proj-1' },
      { type: 'subscribe_project', projectId: 'proj-2' },
    ]);

    // Pong heartbeat handled cleanly
    sock.triggerMessage({ type: 'pong', timestamp: 123456 });
    expect(pongs).toEqual([123456]);
    expect(events).toHaveLength(0);

    // Valid WsServerEvent dispatched
    const deltaEvent: WsServerEvent = {
      type: 'token_delta',
      projectId: 'proj-2',
      threadId: 'thread-1',
      agentId: 'agent-1',
      delta: 'Merhaba',
    };
    sock.triggerMessage(deltaEvent);
    expect(events).toEqual([deltaEvent]);

    // Invalid JSON or schema is ignored safely
    sock.triggerMessage('{not-json');
    sock.triggerMessage({ type: 'unknown_event' });
    expect(events).toHaveLength(1);

    wsClient.disconnect();
  });

  it('reconnects with exponential backoff and stops after disconnect()', () => {
    const wsClient = new OfficeWsClient({
      url: 'ws://127.0.0.1:4310/ws',
      WebSocketImpl: MockWebSocket,
      baseReconnectDelayMs: 100,
      maxReconnectDelayMs: 400,
    });

    wsClient.connect();
    expect(MockWebSocket.instances).toHaveLength(1);

    MockWebSocket.instances[0]!.triggerClose();
    vi.advanceTimersByTime(99);
    expect(MockWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(2);

    // Second failure doubles backoff to 200ms
    MockWebSocket.instances[1]!.triggerClose();
    vi.advanceTimersByTime(199);
    expect(MockWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(3);

    wsClient.disconnect();
    vi.advanceTimersByTime(5000);
    expect(MockWebSocket.instances).toHaveLength(3);
  });
});

describe('createOfficeStore', () => {
  function createMockApi() {
    const proj1 = makeProject({ id: 'proj-1', name: 'Proje 1' });
    const proj2 = makeProject({ id: 'proj-2', name: 'Proje 2' });
    const agent1 = makeAgent({ id: 'agent-1', projectId: 'proj-1' });
    const agent2 = makeAgent({ id: 'agent-2', projectId: 'proj-2', slug: 'frontend' });
    const mcp1 = makeMcp({ id: 'mcp-1', projectId: 'proj-1' });
    const thread1 = makeThread({ id: 'thread-1', projectId: 'proj-1', title: 'Ana Sohbet' });
    const msg1 = makeMessage({ id: 'msg-1', threadId: 'thread-1', content: 'İlk mesaj' });
    const task1 = makeTask({ id: 'task-1', projectId: 'proj-1', threadId: 'thread-1' });
    const sub1 = makeSubtask({ id: 'sub-1', taskRunId: 'task-1' });
    const app1 = makeApproval({ id: 'app-1', taskRunId: 'task-1' });
    const metrics1 = makeMetrics({ projectId: 'proj-1' });
    const notif1: NotificationSettingsDto = {
      telegramBotTokenConfigured: false,
      telegramChatId: null,
      webhookUrl: null,
      desktopNotificationsEnabled: true,
    };

    const createdThreads: ThreadRecord[] = [];

    const api = {
      listProjects: vi.fn(async () => [proj1, proj2]),
      createProject: vi.fn(async (input) => makeProject({ id: 'proj-3', name: input.name, rootPath: input.rootPath })),
      updateProject: vi.fn(async (id, input) => makeProject({ id, ...input })),
      deleteProject: vi.fn(async () => undefined),
      listAgents: vi.fn(async (projectId?: string) => (projectId === 'proj-2' ? [agent2] : [agent1])),
      createAgent: vi.fn(async (input) => makeAgent({ ...input, id: 'agent-created' })),
      updateAgent: vi.fn(async (id, input) => makeAgent({ id, ...input })),
      deleteAgent: vi.fn(async () => undefined),
      listMcpServers: vi.fn(async (projectId?: string) => (projectId === 'proj-1' ? [mcp1] : [])),
      createMcpServer: vi.fn(async (input) => makeMcp({ ...input, id: 'mcp-created' })),
      updateMcpServer: vi.fn(async (id, input) => makeMcp({ id, ...input })),
      deleteMcpServer: vi.fn(async () => undefined),
      listThreads: vi.fn(async (projectId: string) => {
        if (projectId === 'proj-1') return [thread1];
        return createdThreads.filter((t) => t.projectId === projectId);
      }),
      createThread: vi.fn(async (input: { projectId: string; title: string }) => {
        const t = makeThread({ id: `thread-auto-${createdThreads.length + 1}`, ...input });
        createdThreads.push(t);
        return t;
      }),
      listMessages: vi.fn(async (threadId: string) => (threadId === 'thread-1' ? [msg1] : [])),
      postMessage: vi.fn(async (threadId: string, input: { content: string }) => ({
        message: makeMessage({ id: 'msg-posted', threadId, content: input.content }),
        taskRun: makeTask({ id: 'task-posted', projectId: 'proj-1', threadId, goal: input.content }),
      })),
      listTasks: vi.fn(async (projectId: string) => (projectId === 'proj-1' ? [task1] : [])),
      getTask: vi.fn(async (taskRunId: string) => ({
        taskRun: makeTask({ id: taskRunId }),
        subtasks: taskRunId === 'task-1' ? [sub1] : [],
      })),
      updateTaskCircuitBreaker: vi.fn(async (taskRunId: string, patch) =>
        makeTask({
          id: taskRunId,
          cbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG, ...patch },
        }),
      ),
      getTaskDiff: vi.fn(async (taskRunId: string): Promise<TaskDiffResponseDto> => ({
        taskRunId,
        taskBranch: 'ai/task-1',
        baseBranch: 'main',
        diff: '+hello',
        files: [{ path: 'README.md', additions: 1, deletions: 0, status: 'modified' }],
      })),
      listApprovals: vi.fn(async (params?: { projectId?: string }) =>
        params?.projectId === 'proj-1' ? [app1] : [],
      ),
      resolveApproval: vi.fn(async (approvalId: string, input: { approved: boolean; reviewerNote?: string }) =>
        makeApproval({
          id: approvalId,
          status: input.approved ? 'APPROVED' : 'REJECTED',
          reviewerNote: input.reviewerNote ?? null,
          resolvedAt: 9999,
        }),
      ),
      getTokenMetrics: vi.fn(async (params?: { projectId?: string; taskRunId?: string }) =>
        makeMetrics({ projectId: params?.projectId ?? 'proj-1', taskRunId: params?.taskRunId ?? null }),
      ),
      getNotificationSettings: vi.fn(async () => notif1),
      updateNotificationSettings: vi.fn(async (input) => ({
        ...notif1,
        ...input,
        telegramBotTokenConfigured: Boolean(input.telegramBotToken),
      })),
      listCliBackends: vi.fn(async (): Promise<CliBackendStatus[]> => [
        {
          backend: 'agy',
          installed: true,
          executablePath: '/usr/local/bin/agy',
          supportsResume: true,
          supportsJsonOutput: true,
        },
        {
          backend: 'gemini',
          installed: false,
          executablePath: null,
          supportsResume: true,
          supportsJsonOutput: true,
        },
      ]),
    };

    const ws = {
      subscribeProject: vi.fn(),
      unsubscribeProject: vi.fn(),
    };

    return { api, ws };
  }

  it('initializes, switches projects with isolation, and auto-creates Genel Sohbet thread when empty', async () => {
    const { api, ws } = createMockApi();
    const store = createOfficeStore({
      api: api as unknown as OfficeApiClient,
      ws: ws as unknown as OfficeWsClient,
    });

    await store.getState().initialize();

    let state = store.getState();
    expect(state.projects).toHaveLength(2);
    expect(state.activeProjectId).toBe('proj-1');
    expect(state.activeThreadId).toBe('thread-1');
    expect(state.messagesByThread['thread-1']).toHaveLength(1);
    expect(state.agents).toHaveLength(1);
    expect(state.mcpServers).toHaveLength(1);
    expect(state.tasksById['task-1']?.id).toBe('task-1');
    expect(state.approvals).toHaveLength(1);
    expect(state.cliBackends).toHaveLength(2);
    expect(state.cliBackends[0]?.backend).toBe('agy');
    expect(ws.subscribeProject).toHaveBeenCalledWith('proj-1');

    // Switch to proj-2 which has 0 threads -> auto-creates "Genel Sohbet" and clears proj-1 state
    await store.getState().selectProject('proj-2');
    state = store.getState();
    expect(state.activeProjectId).toBe('proj-2');
    expect(api.createThread).toHaveBeenCalledWith({ projectId: 'proj-2', title: 'Genel Sohbet' });
    expect(state.threads).toHaveLength(1);
    expect(state.threads[0]?.title).toBe('Genel Sohbet');
    expect(state.activeThreadId).toBe(state.threads[0]?.id);
    expect(state.messagesByThread['thread-1']).toBeUndefined();
    expect(state.tasksById['task-1']).toBeUndefined();
    expect(state.approvals).toHaveLength(0);
    expect(state.agents.map((a) => a.id)).toEqual(['agent-2']);
    expect(ws.subscribeProject).toHaveBeenLastCalledWith('proj-2');
  });

  it('supports CRUD, sendMessage, updateCircuitBreaker toggle, fetchTaskDiff, and resolveApproval', async () => {
    const { api, ws } = createMockApi();
    const store = createOfficeStore({
      api: api as unknown as OfficeApiClient,
      ws: ws as unknown as OfficeWsClient,
    });

    await store.getState().initialize();

    const msgRes = await store.getState().sendMessage({ content: 'Yeni özellik ekle' });
    expect(msgRes.taskRun?.id).toBe('task-posted');
    expect(store.getState().messagesByThread['thread-1']?.some((m) => m.id === 'msg-posted')).toBe(true);
    expect(store.getState().activeTaskId).toBe('task-posted');

    const toggled = await store.getState().updateCircuitBreaker('task-1', { mode: 'disabled' });
    expect(toggled.cbConfig.mode).toBe('disabled');
    expect(store.getState().tasksById['task-1']?.cbConfig.mode).toBe('disabled');

    const diff = await store.getState().fetchTaskDiff('task-1');
    expect(diff.files[0]?.path).toBe('README.md');

    const resolved = await store.getState().resolveApproval('app-1', {
      approved: true,
      reviewerNote: 'Onaylandı',
    });
    expect(resolved.status).toBe('APPROVED');
    expect(store.getState().approvals.find((a) => a.id === 'app-1')?.status).toBe('APPROVED');

    const createdAgent = await store.getState().createAgent({
      projectId: 'proj-1',
      slug: 'qa',
      name: 'QA Uzmanı',
      roleKind: 'specialist',
      systemPrompt: 'Test everything.',
      provider: 'anthropic',
      model: 'claude-3-7-sonnet',
    });
    expect(store.getState().agents.some((a) => a.id === createdAgent.id)).toBe(true);

    await store.getState().updateAgent(createdAgent.id, { model: 'claude-opus-4' });
    expect(store.getState().agents.find((a) => a.id === createdAgent.id)?.model).toBe('claude-opus-4');

    await store.getState().deleteAgent(createdAgent.id);
    expect(store.getState().agents.some((a) => a.id === createdAgent.id)).toBe(false);

    const createdMcp = await store.getState().createMcpServer({
      projectId: 'proj-1',
      name: 'git',
      transport: 'stdio',
      commandOrUrl: 'uvx',
    });
    expect(store.getState().mcpServers.some((m) => m.id === createdMcp.id)).toBe(true);
    await store.getState().updateMcpServer(createdMcp.id, { enabled: false });
    expect(store.getState().mcpServers.find((m) => m.id === createdMcp.id)?.enabled).toBe(false);
    await store.getState().deleteMcpServer(createdMcp.id);
    expect(store.getState().mcpServers.some((m) => m.id === createdMcp.id)).toBe(false);

    // Thread, task, metrics, notifications, project CRUD, wsConnected, clearError
    const createdThread = await store.getState().createThread('Mimari Tartışma');
    expect(store.getState().activeThreadId).toBe(createdThread.id);
    await store.getState().selectThread('thread-1');
    expect(store.getState().activeThreadId).toBe('thread-1');

    await store.getState().selectTask('task-1');
    expect(store.getState().subtasksByTaskId['task-1']).toHaveLength(1);

    const metrics = await store.getState().fetchMetrics('task-1');
    expect(metrics?.taskRunId).toBe('task-1');

    const updatedNotif = await store.getState().updateNotificationSettings({
      telegramBotToken: 'bot-tok',
      telegramChatId: '999',
    });
    expect(updatedNotif.telegramBotTokenConfigured).toBe(true);

    const newProj = await store.getState().createProject({ name: 'Yeni', rootPath: 'C:/yeni' });
    expect(store.getState().activeProjectId).toBe(newProj.id);
    await store.getState().updateProject(newProj.id, { name: 'Güncel' });
    expect(store.getState().projects.find((p) => p.id === newProj.id)?.name).toBe('Güncel');
    await store.getState().deleteProject(newProj.id);
    expect(store.getState().activeProjectId).toBe('proj-1');

    store.getState().setWsConnected(true);
    expect(store.getState().wsConnected).toBe(true);

    api.createThread.mockRejectedValueOnce(new ApiClientError(400, 'Geçersiz başlık'));
    await expect(store.getState().createThread('   ')).rejects.toThrow('Geçersiz başlık');
    expect(store.getState().error).toBe('Geçersiz başlık');
    store.getState().clearError();
    expect(store.getState().error).toBeNull();
  });

  it('applies all 10 WsServerEvent types cleanly, idempotently, and isolates by activeProjectId', async () => {
    const { api, ws } = createMockApi();
    const store = createOfficeStore({
      api: api as unknown as OfficeApiClient,
      ws: ws as unknown as OfficeWsClient,
    });
    await store.getState().initialize();

    const apply = store.getState().applyWsEvent;

    // 1. token_delta accumulates per agentId
    apply({
      type: 'token_delta',
      projectId: 'proj-1',
      threadId: 'thread-1',
      agentId: 'agent-1',
      delta: 'Çözüm ',
    });
    apply({
      type: 'token_delta',
      projectId: 'proj-1',
      threadId: 'thread-1',
      agentId: 'agent-1',
      delta: 'hazır.',
    });
    expect(store.getState().streamingByAgent['agent-1']).toBe('Çözüm hazır.');

    // 2. message_created deduplicates by id and clears streamingByAgent[agentId]
    const agentMsg = makeMessage({
      id: 'msg-agent-1',
      threadId: 'thread-1',
      senderType: 'agent',
      senderAgentId: 'agent-1',
      content: 'Çözüm hazır.',
    });
    apply({ type: 'message_created', projectId: 'proj-1', threadId: 'thread-1', message: agentMsg });
    apply({ type: 'message_created', projectId: 'proj-1', threadId: 'thread-1', message: agentMsg });
    expect(
      store.getState().messagesByThread['thread-1']?.filter((m) => m.id === 'msg-agent-1'),
    ).toHaveLength(1);
    expect(store.getState().streamingByAgent['agent-1']).toBeUndefined();

    // 3. discussion_message appends internal discussion into messagesByThread
    const discMsg = makeMessage({
      id: 'msg-disc-1',
      threadId: 'thread-1',
      taskRunId: 'task-1',
      senderType: 'agent',
      senderAgentId: 'agent-1',
      visibility: 'internal_discussion',
      content: 'Şema tasarımını tartışalım.',
    });
    apply({
      type: 'discussion_message',
      projectId: 'proj-1',
      threadId: 'thread-1',
      taskRunId: 'task-1',
      message: discMsg,
    });
    apply({
      type: 'discussion_message',
      projectId: 'proj-1',
      threadId: 'thread-1',
      taskRunId: 'task-1',
      message: discMsg,
    });
    expect(
      store.getState().messagesByThread['thread-1']?.filter((m) => m.id === 'msg-disc-1'),
    ).toHaveLength(1);

    // 4. tool_trace appends idempotently into toolTracesByTask
    const traceEvent: WsServerEvent = {
      type: 'tool_trace',
      projectId: 'proj-1',
      threadId: 'thread-1',
      taskRunId: 'task-1',
      agentId: 'agent-1',
      toolName: 'read_file',
      status: 'completed',
      summary: 'Read src/index.ts',
      createdAt: 5000,
    };
    apply(traceEvent);
    apply(traceEvent);
    expect(store.getState().toolTracesByTask['task-1']).toHaveLength(1);

    // 5. task_state_changed updates tasksById
    apply({
      type: 'task_state_changed',
      projectId: 'proj-1',
      taskRun: makeTask({ id: 'task-1', status: 'COMPLETED' }),
    });
    expect(store.getState().tasksById['task-1']?.status).toBe('COMPLETED');

    // 6. subtask_updated updates subtasksByTaskId
    apply({
      type: 'subtask_updated',
      projectId: 'proj-1',
      subtask: makeSubtask({ id: 'sub-1', taskRunId: 'task-1', status: 'COMPLETED' }),
    });
    expect(store.getState().subtasksByTaskId['task-1']?.[0]?.status).toBe('COMPLETED');

    // 7 & 8. approval_created & approval_resolved
    const newApp = makeApproval({ id: 'app-2', status: 'PENDING' });
    apply({ type: 'approval_created', projectId: 'proj-1', approval: newApp });
    expect(store.getState().approvals.some((a) => a.id === 'app-2')).toBe(true);
    apply({
      type: 'approval_resolved',
      projectId: 'proj-1',
      approval: { ...newApp, status: 'REJECTED', reviewerNote: 'Hayır', resolvedAt: 7000 },
    });
    expect(store.getState().approvals.find((a) => a.id === 'app-2')?.status).toBe('REJECTED');

    // 9. cost_updated updates metrics idempotently and updates task spentUsd
    const costEvent: WsServerEvent = {
      type: 'cost_updated',
      projectId: 'proj-1',
      taskRunId: 'task-1',
      totalTaskUsd: 0.35,
      entry: {
        id: 'led-1',
        projectId: 'proj-1',
        taskRunId: 'task-1',
        agentId: 'agent-1',
        provider: 'openai',
        model: 'gpt-4.1',
        inputTokens: 500,
        cachedInputTokens: 100,
        outputTokens: 150,
        costUsd: 0.03,
        latencyMs: 320,
        createdAt: 6000,
      },
    };
    apply(costEvent);
    apply(costEvent); // duplicate ignored
    expect(store.getState().metrics?.totalInputTokens).toBe(1500);
    expect(store.getState().metrics?.totalCostUsd).toBeCloseTo(0.08, 6);
    expect(store.getState().metrics?.callCount).toBe(3);
    expect(store.getState().tasksById['task-1']?.spentUsd).toBe(0.35);

    // 10. agent_updated hot-swaps agent in place (and supports 'global' projectId)
    apply({
      type: 'agent_updated',
      projectId: 'global',
      agent: makeAgent({ id: 'agent-1', projectId: null, model: 'o3-mini' }),
    });
    expect(store.getState().agents.find((a) => a.id === 'agent-1')?.model).toBe('o3-mini');

    // Cross-project event for proj-2 is ignored while proj-1 is active
    apply({
      type: 'token_delta',
      projectId: 'proj-2',
      threadId: 'thread-x',
      agentId: 'agent-99',
      delta: 'leak',
    });
    expect(store.getState().streamingByAgent['agent-99']).toBeUndefined();
  });

  it('clears stale streamingByAgent entries on non-RUNNING subtask_updated and terminal/paused task_state_changed', async () => {
    const { api, ws } = createMockApi();
    const store = createOfficeStore({
      api: api as unknown as OfficeApiClient,
      ws: ws as unknown as OfficeWsClient,
    });
    await store.getState().initialize();

    const apply = store.getState().applyWsEvent;

    // Seed subtasks for task-1 assigned to agent-1 and agent-2
    apply({
      type: 'subtask_updated',
      projectId: 'proj-1',
      subtask: makeSubtask({ id: 'sub-1', taskRunId: 'task-1', assignedAgentId: 'agent-1', status: 'RUNNING' }),
    });
    apply({
      type: 'subtask_updated',
      projectId: 'proj-1',
      subtask: makeSubtask({ id: 'sub-2', taskRunId: 'task-1', assignedAgentId: 'agent-2', status: 'RUNNING' }),
    });

    // Both agents stream deltas; RUNNING update keeps stream
    apply({ type: 'token_delta', projectId: 'proj-1', threadId: 'thread-1', agentId: 'agent-1', delta: 'part-1' });
    apply({ type: 'token_delta', projectId: 'proj-1', threadId: 'thread-1', agentId: 'agent-2', delta: 'part-2' });
    apply({ type: 'token_delta', projectId: 'proj-1', threadId: 'thread-1', agentId: 'agent-other', delta: 'keep' });
    apply({
      type: 'subtask_updated',
      projectId: 'proj-1',
      subtask: makeSubtask({ id: 'sub-1', taskRunId: 'task-1', assignedAgentId: 'agent-1', status: 'RUNNING' }),
    });
    expect(store.getState().streamingByAgent['agent-1']).toBe('part-1');

    // Non-RUNNING subtask clears only that subtask's assignedAgentId
    apply({
      type: 'subtask_updated',
      projectId: 'proj-1',
      subtask: makeSubtask({ id: 'sub-1', taskRunId: 'task-1', assignedAgentId: 'agent-1', status: 'FAILED' }),
    });
    expect(store.getState().streamingByAgent['agent-1']).toBeUndefined();
    expect(store.getState().streamingByAgent['agent-2']).toBe('part-2');

    // Terminal / paused task_state_changed clears streams for all subtask agents of that task
    for (const status of [
      'CIRCUIT_BROKEN',
      'APPROVAL_REQUIRED',
      'BLOCKED_ON_USER',
      'FAILED',
      'COMPLETED',
    ] as const) {
      apply({ type: 'token_delta', projectId: 'proj-1', threadId: 'thread-1', agentId: 'agent-1', delta: 'x' });
      apply({ type: 'token_delta', projectId: 'proj-1', threadId: 'thread-1', agentId: 'agent-2', delta: 'y' });
      apply({
        type: 'task_state_changed',
        projectId: 'proj-1',
        taskRun: makeTask({ id: 'task-1', status }),
      });
      expect(store.getState().streamingByAgent['agent-1']).toBeUndefined();
      expect(store.getState().streamingByAgent['agent-2']).toBeUndefined();
      expect(store.getState().streamingByAgent['agent-other']).toBe('keep');
    }
  });

  it('deduplicates concurrent initialize() calls so StrictMode double-mount never double-creates Genel Sohbet', async () => {
    const { api, ws } = createMockApi();
    let releaseProjects!: (projects: ProjectConfig[]) => void;
    api.listProjects.mockImplementationOnce(
      () =>
        new Promise<ProjectConfig[]>((resolve) => {
          releaseProjects = resolve;
        }),
    );

    const store = createOfficeStore({
      api: api as unknown as OfficeApiClient,
      ws: ws as unknown as OfficeWsClient,
    });

    const p1 = store.getState().initialize();
    const p2 = store.getState().initialize();

    releaseProjects([makeProject({ id: 'proj-2', name: 'Boş Proje' })]);
    await Promise.all([p1, p2]);

    expect(api.listProjects).toHaveBeenCalledTimes(1);
    expect(api.createThread).toHaveBeenCalledTimes(1);
    expect(api.createThread).toHaveBeenCalledWith({ projectId: 'proj-2', title: 'Genel Sohbet' });
    expect(store.getState().threads).toHaveLength(1);
  });

  it('rejects stale responses across proj-A -> proj-B -> proj-A and preserves in-flight WS events', async () => {
    const { api, ws } = createMockApi();

    let resolveStaleA!: (agents: AgentProfile[]) => void;
    let resolveFreshA!: (agents: AgentProfile[]) => void;
    let resolveB!: (agents: AgentProfile[]) => void;
    let agentCallCount = 0;

    api.listAgents.mockImplementation(async (projectId?: string) => {
      agentCallCount += 1;
      if (projectId === 'proj-1' && agentCallCount === 1) {
        return new Promise<AgentProfile[]>((resolve) => {
          resolveStaleA = resolve;
        });
      }
      if (projectId === 'proj-2') {
        return new Promise<AgentProfile[]>((resolve) => {
          resolveB = resolve;
        });
      }
      return new Promise<AgentProfile[]>((resolve) => {
        resolveFreshA = resolve;
      });
    });

    const store = createOfficeStore({
      api: api as unknown as OfficeApiClient,
      ws: ws as unknown as OfficeWsClient,
    });

    // A -> B -> A race
    const sel1 = store.getState().selectProject('proj-1');
    const sel2 = store.getState().selectProject('proj-2');
    const sel3 = store.getState().selectProject('proj-1');

    // Emit live WS events for proj-1 while sel3 HTTP fetch is still in flight
    store.getState().applyWsEvent({
      type: 'message_created',
      projectId: 'proj-1',
      threadId: 'thread-1',
      message: makeMessage({ id: 'msg-inflight', threadId: 'thread-1', content: 'Canlı mesaj', createdAt: 2000 }),
    });
    store.getState().applyWsEvent({
      type: 'task_state_changed',
      projectId: 'proj-1',
      taskRun: makeTask({ id: 'task-inflight', projectId: 'proj-1', updatedAt: 9999 }),
    });
    store.getState().applyWsEvent({
      type: 'approval_created',
      projectId: 'proj-1',
      approval: makeApproval({ id: 'app-inflight', taskRunId: 'task-inflight' }),
    });

    // Fresh proj-A resolves first
    resolveFreshA([makeAgent({ id: 'agent-fresh', projectId: 'proj-1', name: 'Fresh Agent' })]);
    await sel3;

    // Now proj-B and stale proj-A resolve out of order AFTER sel3
    resolveB([makeAgent({ id: 'agent-b', projectId: 'proj-2', name: 'B Agent' })]);
    resolveStaleA([makeAgent({ id: 'agent-stale', projectId: 'proj-1', name: 'Stale Agent' })]);
    await Promise.all([sel1, sel2]);

    const state = store.getState();
    expect(state.activeProjectId).toBe('proj-1');
    expect(state.agents.map((a) => a.id)).toEqual(['agent-fresh']);
    expect(state.messagesByThread['thread-1']?.some((m) => m.id === 'msg-1')).toBe(true);
    expect(state.messagesByThread['thread-1']?.some((m) => m.id === 'msg-inflight')).toBe(true);
    expect(state.tasksById['task-1']?.id).toBe('task-1');
    expect(state.tasksById['task-inflight']?.id).toBe('task-inflight');
    expect(state.approvals.some((a) => a.id === 'app-1')).toBe(true);
    expect(state.approvals.some((a) => a.id === 'app-inflight')).toBe(true);
    expect(state.loading).toBe(false);
  });

  it('fetches cliBackends via fetchCliBackends() and falls back to [] non-fatally if listCliBackends fails', async () => {
    const { api, ws } = createMockApi();
    api.listCliBackends.mockRejectedValueOnce(new Error('CLI probe unavailable'));

    const store = createOfficeStore({
      api: api as unknown as OfficeApiClient,
      ws: ws as unknown as OfficeWsClient,
    });

    await store.getState().initialize();
    expect(store.getState().error).toBeNull();
    expect(store.getState().cliBackends).toEqual([]);

    await store.getState().fetchCliBackends();
    expect(store.getState().cliBackends).toHaveLength(2);
    expect(store.getState().cliBackends[0]?.installed).toBe(true);
  });
});
