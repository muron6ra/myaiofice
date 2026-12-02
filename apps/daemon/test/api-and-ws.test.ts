import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  EmbeddingService,
  McpHub,
  OfficeDatabase,
  ModelRegistry,
  createRepositories,
} from '@myaioffice/core';
import {
  AgentProfileSchema,
  ApprovalRequestSchema,
  PostMessageResponseSchema,
  ProjectConfigSchema,
  TaskDiffResponseSchema,
  TokenMetricsSummarySchema,
  type AgentProfile,
  type WsServerEvent,
} from '@myaioffice/shared';
import {
  createDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';
import { DAEMON_VERSION, main } from '../src/main.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

interface WsClientRecorder {
  ws: WebSocket;
  events: Array<Record<string, unknown>>;
  waitForFrame: <T extends Record<string, unknown>>(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<T>;
  close: () => Promise<void>;
}

async function connectWsClient(url: string): Promise<WsClientRecorder> {
  const ws = new WebSocket(url);
  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (frame: Record<string, unknown>) => boolean;
    resolve: (frame: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(`Failed to connect WebSocket to ${url}`));
    };
    const cleanup = () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
    };
    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
  });

  ws.addEventListener('message', (event) => {
    const raw = typeof event.data === 'string' ? event.data : String(event.data);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    events.push(parsed);

    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]!;
      if (waiter.predicate(parsed)) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(parsed);
      }
    }
  });

  const waitForFrame = <T extends Record<string, unknown>>(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 15_000,
  ): Promise<T> => {
    const existing = events.find(predicate);
    if (existing) {
      return Promise.resolve(existing as T);
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) {
          waiters.splice(idx, 1);
        }
        reject(
          new Error(
            `Timed out waiting for WS frame after ${timeoutMs}ms. Received types: ${events
              .map((e) => String(e.type))
              .join(', ')}`,
          ),
        );
      }, timeoutMs);

      waiters.push({
        predicate,
        resolve: (frame) => resolve(frame as T),
        reject,
        timer,
      });
    });
  };

  const close = async () => {
    if (ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 1_000);
      ws.addEventListener(
        'close',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.close();
    });
  };

  return { ws, events, waitForFrame, close };
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; headers: Headers; body: T }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  const body = (text.length > 0 ? JSON.parse(text) : undefined) as T;
  return { status: res.status, headers: res.headers, body };
}

describe('Daemon server full REST + WebSocket integration', () => {
  const handles: DaemonServerHandle[] = [];
  const wsClients: WsClientRecorder[] = [];
  const tempDirs: string[] = [];

  async function createTempGitRepo(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'myaioffice-daemon-e2e-'));
    tempDirs.push(dir);
    await git(dir, 'init', '-b', 'main');
    await git(dir, 'config', 'user.name', 'Test User');
    await git(dir, 'config', 'user.email', 'test@example.com');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'daemon-e2e-repo', version: '1.0.0', type: 'module' }, null, 2),
      'utf8',
    );
    writeFileSync(join(dir, 'README.md'), '# Daemon E2E Repo\n', 'utf8');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-m', 'initial commit');
    return dir;
  }

  afterEach(async () => {
    while (wsClients.length > 0) {
      await wsClients.pop()!.close().catch(() => {});
    }
    while (handles.length > 0) {
      await handles.pop()!.close().catch(() => {});
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it(
    'runs end-to-end REST CRUD, live WS streaming, model hot-swap, circuit breaker toggle, approval resolution, diff, and token metrics',
    { timeout: 30_000 },
    async () => {
      const repoPath = await createTempGitRepo();
      const observedBackendModels: Array<{ provider: string; model: string }> = [];
      let backendStreamTurn = 0;

      const mockRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent: AgentProfile) => {
          if (agent.slug === '@backend') {
            observedBackendModels.push({ provider: agent.provider, model: agent.model });
          }

          return new MockLanguageModelV1({
            provider: `${agent.provider}.mock`,
            modelId: agent.model,
            doGenerate: async () => ({
              rawCall: { rawPrompt: null, rawSettings: {} },
              finishReason: 'stop',
              usage: { promptTokens: 25, completionTokens: 10 },
              text: JSON.stringify({
                route: 'DIRECT_REPLY',
                reason: 'Fallback response',
                directReply: 'OK',
              }),
            }),
            doStream: async () => {
              backendStreamTurn += 1;
              if (backendStreamTurn === 1) {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-delta', textDelta: 'Creating src/feature.ts...' },
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'tc-write-1',
                        toolName: 'write_file',
                        args: JSON.stringify({
                          path: 'src/feature.ts',
                          content: 'export const featureEnabled = true;\n',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 120, completionTokens: 30 },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }

              if (backendStreamTurn === 2 || backendStreamTurn === 3) {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-delta', textDelta: 'Running test check...' },
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: `tc-fail-${backendStreamTurn}`,
                        toolName: 'complete_subtask',
                        args: JSON.stringify({
                          summary: 'Verification failed on smoke assertion',
                          testsPassed: false,
                          testOutputSummary: 'ERR_E2E_ASSERTION_FAILED',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 80, completionTokens: 20 },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }

              if (backendStreamTurn === 4) {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      { type: 'text-delta', textDelta: 'Requesting push approval...' },
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'tc-push-4',
                        toolName: 'run_command',
                        args: JSON.stringify({
                          command: 'git push origin feature',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 90, completionTokens: 25 },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }

              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-delta', textDelta: 'Finalizing feature...' },
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'tc-complete-5',
                      toolName: 'complete_subtask',
                      args: JSON.stringify({
                        summary: 'Implemented src/feature.ts and verified cleanly.',
                        testsPassed: true,
                        testOutputSummary: 'All tests green',
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: 110, completionTokens: 35 },
                    },
                  ],
                  initialDelayInMs: null,
                  chunkDelayInMs: null,
                }),
              };
            },
          });
        },
      });

      const handle = await createDaemonServer({
        config: { dbPath: ':memory:', port: 0 },
        modelRegistry: mockRegistry,
        embeddingService: new EmbeddingService(),
      });
      handles.push(handle);

      const started = await handle.start();
      expect(started.port).toBeGreaterThan(0);
      expect(started.address).toContain(`:${started.port}`);

      const baseUrl = `http://127.0.0.1:${started.port}`;

      // Verify CORS headers & health endpoint
      const healthRes = await fetchJson<{ status: string; version: string; uptimeMs: number }>(
        `${baseUrl}/api/health`,
        {
          headers: { Origin: 'http://127.0.0.1:3000' },
        },
      );
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.status).toBe('ok');
      expect(healthRes.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3000');

      // 1. Create project -> auto-seeded default agents
      const createProjRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'E2E Office Project',
          rootPath: repoPath,
          defaultCbConfig: {
            mode: 'enabled',
            maxBudgetUsd: 5,
            maxTurns: 40,
            maxDiscussionRounds: 6,
            maxIdenticalFailures: 2,
          },
        }),
      });
      expect(createProjRes.status).toBe(201);
      const project = ProjectConfigSchema.parse(createProjRes.body);

      const agentsRes = await fetchJson<unknown[]>(
        `${baseUrl}/api/agents?projectId=${project.id}`,
      );
      expect(agentsRes.status).toBe(200);
      const agents = agentsRes.body.map((a) => AgentProfileSchema.parse(a));
      const backendAgent = agents.find((a) => a.slug === '@backend');
      expect(backendAgent).toBeDefined();
      expect(agents.map((a) => a.slug)).toEqual(
        expect.arrayContaining(['@router', '@manager', '@backend', '@frontend', '@qa']),
      );

      // 2. Create thread
      const threadRes = await fetchJson<{ id: string; projectId: string; title: string }>(
        `${baseUrl}/api/threads`,
        {
          method: 'POST',
          body: JSON.stringify({ projectId: project.id, title: 'Feature Thread' }),
        },
      );
      expect(threadRes.status).toBe(201);
      const thread = threadRes.body;

      // 3. Connect real WebSocket & subscribe to project (pong guarantees subscription order)
      const wsClient = await connectWsClient(`ws://127.0.0.1:${started.port}/ws`);
      wsClients.push(wsClient);

      wsClient.ws.send(JSON.stringify({ type: 'subscribe_project', projectId: project.id }));
      wsClient.ws.send(JSON.stringify({ type: 'ping', timestamp: 778899 }));
      const pong = await wsClient.waitForFrame<{ type: string; timestamp: number }>(
        (f) => f.type === 'pong' && f.timestamp === 778899,
      );
      expect(pong.timestamp).toBe(778899);

      // 4. Hot-swap @backend agent model via PATCH /api/agents/:id -> live agent_updated over WS
      const hotSwapRes = await fetchJson<unknown>(
        `${baseUrl}/api/agents/${backendAgent!.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            provider: 'openai',
            model: 'gpt-4o',
          }),
        },
      );
      expect(hotSwapRes.status).toBe(200);
      const hotSwappedAgent = AgentProfileSchema.parse(hotSwapRes.body);
      expect(hotSwappedAgent.provider).toBe('openai');
      expect(hotSwappedAgent.model).toBe('gpt-4o');

      const agentUpdatedFrame = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'agent_updated' }>
      >((f) => f.type === 'agent_updated' && (f.agent as AgentProfile)?.id === backendAgent!.id);
      expect(agentUpdatedFrame.projectId).toBe(project.id);
      expect(agentUpdatedFrame.agent.model).toBe('gpt-4o');

      // 5. Post message -> orchestrator runs -> trips circuit breaker after 2 identical failures
      const postMsgRes = await fetchJson<unknown>(
        `${baseUrl}/api/threads/${thread.id}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: '/gorev Implement feature module and push',
            targetAgentSlug: '@backend',
            circuitBreakerMode: 'enabled',
          }),
        },
      );
      expect(postMsgRes.status).toBe(201);
      const postDto = PostMessageResponseSchema.parse(postMsgRes.body);
      expect(postDto.taskRun).not.toBeNull();
      const taskId = postDto.taskRun!.id;

      // Wait for CIRCUIT_BROKEN over real WebSocket
      const brokenEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'task_state_changed' }>
      >(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'CIRCUIT_BROKEN',
      );
      expect(brokenEvent.taskRun.status).toBe('CIRCUIT_BROKEN');

      // Verify live token_delta, message_created, and cost_updated arrived over WS
      expect(wsClient.events.some((e) => e.type === 'message_created')).toBe(true);
      expect(wsClient.events.some((e) => e.type === 'cost_updated')).toBe(true);
      expect(wsClient.events.some((e) => e.type === 'token_delta')).toBe(true);

      // 6. Toggle circuit breaker via PATCH /api/tasks/:id/circuit-breaker -> resumes -> hits PolicyGate git_push approval
      const cbPatchRes = await fetchJson<{ id: string; cbConfig: { mode: string } }>(
        `${baseUrl}/api/tasks/${taskId}/circuit-breaker`,
        {
          method: 'PATCH',
          body: JSON.stringify({ mode: 'disabled' }),
        },
      );
      expect(cbPatchRes.status).toBe(200);
      expect(cbPatchRes.body.cbConfig.mode).toBe('disabled');

      const approvalCreatedEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'approval_created' }>
      >((f) => f.type === 'approval_created');
      expect(approvalCreatedEvent.approval.actionKind).toBe('git_push');

      const approvalPausedEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'task_state_changed' }>
      >(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'APPROVAL_REQUIRED',
      );
      expect(approvalPausedEvent.taskRun.status).toBe('APPROVAL_REQUIRED');

      // Verify pending approvals endpoint
      const pendingApprovalsRes = await fetchJson<unknown[]>(
        `${baseUrl}/api/approvals?projectId=${project.id}&status=PENDING`,
      );
      expect(pendingApprovalsRes.status).toBe(200);
      expect(pendingApprovalsRes.body).toHaveLength(1);
      const pendingApproval = ApprovalRequestSchema.parse(pendingApprovalsRes.body[0]);
      expect(pendingApproval.id).toBe(approvalCreatedEvent.approval.id);

      // 7. Resolve ApprovalRequest via POST /api/approvals/:id/resolve -> completes task
      const resolveApprovalRes = await fetchJson<unknown>(
        `${baseUrl}/api/approvals/${pendingApproval.id}/resolve`,
        {
          method: 'POST',
          body: JSON.stringify({
            approved: true,
            reviewerNote: 'Approved for E2E verification',
          }),
        },
      );
      expect(resolveApprovalRes.status).toBe(200);
      const resolvedApproval = ApprovalRequestSchema.parse(resolveApprovalRes.body);
      expect(resolvedApproval.status).toBe('APPROVED');

      const approvalResolvedEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'approval_resolved' }>
      >(
        (f) =>
          f.type === 'approval_resolved' &&
          (f.approval as { id?: string; status?: string })?.id === pendingApproval.id,
      );
      expect(approvalResolvedEvent.approval.status).toBe('APPROVED');

      const completedEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'task_state_changed' }>
      >(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'COMPLETED',
      );
      expect(completedEvent.taskRun.status).toBe('COMPLETED');
      await handle.context.orchestrator.waitForTask(taskId);

      // Confirm hot-swapped model was actually resolved by LlmGateway during execution
      expect(observedBackendModels.length).toBeGreaterThan(0);
      expect(observedBackendModels.every((m) => m.provider === 'openai' && m.model === 'gpt-4o')).toBe(
        true,
      );

      // 8. Inspect GET /api/tasks/:id/diff
      const diffRes = await fetchJson<unknown>(`${baseUrl}/api/tasks/${taskId}/diff`);
      expect(diffRes.status).toBe(200);
      const diffDto = TaskDiffResponseSchema.parse(diffRes.body);
      expect(diffDto.taskRunId).toBe(taskId);
      expect(diffDto.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'src/feature.ts',
            status: 'added',
            additions: 1,
          }),
        ]),
      );
      expect(diffDto.diff).toContain('featureEnabled = true');

      // 9. Inspect GET /api/metrics/tokens
      const metricsRes = await fetchJson<unknown>(
        `${baseUrl}/api/metrics/tokens?taskRunId=${taskId}`,
      );
      expect(metricsRes.status).toBe(200);
      const metricsDto = TokenMetricsSummarySchema.parse(metricsRes.body);
      expect(metricsDto.taskRunId).toBe(taskId);
      expect(metricsDto.callCount).toBe(5);
      expect(metricsDto.totalInputTokens).toBe(120 + 80 + 80 + 90 + 110);
      expect(metricsDto.totalOutputTokens).toBe(30 + 20 + 20 + 25 + 35);
      expect(metricsDto.byAgent.some((row) => row.agentSlug === '@backend')).toBe(true);
      expect(DAEMON_VERSION).toBe('0.1.0');

      // 10. Clean handle.close() closes WS clients, HTTP server, McpHub, and SQLite DB
      await handle.close();
      expect(handle.context.db.db.isOpen).toBe(false);
    },
  );

  it(
    'registers enabled MCP servers from repos.mcp, runs crash recovery on startup, and wires Telegram webhook approval actions',
    { timeout: 20_000 },
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'myaioffice-daemon-boot-'));
      tempDirs.push(tempDir);
      const dbPath = join(tempDir, 'office.db');
      const repoPath = await createTempGitRepo();

      // Seed a pre-existing DB with an enabled MCP server, a disabled MCP server, and an APPROVAL_REQUIRED task
      let seededProjectId: string;
      let enabledMcpId: string;
      let disabledMcpId: string;
      let pendingApprovalId: string;

      {
        const seedDb = new OfficeDatabase(dbPath);
        const seedRepos = createRepositories(seedDb);
        const project = seedRepos.projects.create({
          name: 'BootProj',
          rootPath: repoPath,
          telegramChatId: 'proj-tg-chat-99',
        });
        seededProjectId = project.id;
        const agents = seedRepos.agents.seedDefaultAgents(project.id);
        const backend = agents.find((a) => a.slug === '@backend')!;

        const enabledMcp = seedRepos.mcp.create({
          projectId: project.id,
          name: 'enabled-tools',
          transport: 'stdio',
          commandOrUrl: 'node',
          args: ['-e', 'process.exit(0)'],
          enabled: true,
        });
        enabledMcpId = enabledMcp.id;

        const disabledMcp = seedRepos.mcp.create({
          projectId: null,
          name: 'disabled-tools',
          transport: 'stdio',
          commandOrUrl: 'node',
          args: ['-e', 'process.exit(0)'],
          enabled: false,
        });
        disabledMcpId = disabledMcp.id;

        const thread = seedRepos.threads.create({ projectId: project.id, title: 'Recovery' });
        const task = seedRepos.tasks.createTask({
          projectId: project.id,
          threadId: thread.id,
          goal: 'Resolve approval via Telegram webhook',
          status: 'APPROVAL_REQUIRED',
          baseBranch: 'main',
        });
        const approval = seedRepos.approvals.create({
          taskRunId: task.id,
          agentId: backend.id,
          actionKind: 'git_push',
          payload: { command: 'git push origin task-1', reason: 'Need push' },
          status: 'PENDING',
        });
        pendingApprovalId = approval.id;
        seedDb.close();
      }

      const mcpHub = new McpHub();
      const registerSpy = vi.spyOn(mcpHub, 'registerServer');

      const handle = await createDaemonServer({
        config: {
          dbPath,
          port: 0,
          initialNotifications: {
            telegramWebhookSecret: 'tg-hook-secret',
            desktopNotificationsEnabled: false,
          },
        },
        mcpHub,
        embeddingService: new EmbeddingService(),
      });
      handles.push(handle);

      expect(registerSpy).toHaveBeenCalledTimes(1);
      expect(registerSpy).toHaveBeenCalledWith(expect.objectContaining({ id: enabledMcpId }));
      expect(registerSpy).not.toHaveBeenCalledWith(expect.objectContaining({ id: disabledMcpId }));

      // Trigger Telegram webhook through REST route -> OfficeNotifier -> orchestrator.resumeAfterApproval
      const started = await handle.start();
      const baseUrl = `http://127.0.0.1:${started.port}`;

      const badWebhook = await fetchJson<{ ok: boolean }>(
        `${baseUrl}/api/webhooks/telegram`,
        {
          method: 'POST',
          headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
          body: JSON.stringify({
            callback_query: { id: 'cb-1', data: `approve:${pendingApprovalId}` },
          }),
        },
      );
      expect(badWebhook.status).toBe(401);
      expect(badWebhook.body.ok).toBe(false);

      const goodWebhook = await fetchJson<{ ok: boolean; resolvedApprovalId?: string }>(
        `${baseUrl}/api/webhooks/telegram`,
        {
          method: 'POST',
          headers: { 'x-telegram-bot-api-secret-token': 'tg-hook-secret' },
          body: JSON.stringify({
            callback_query: {
              id: 'cb-2',
              from: { username: 'reviewer' },
              data: `approve:${pendingApprovalId}`,
            },
          }),
        },
      );
      expect(goodWebhook.status).toBe(200);
      expect(goodWebhook.body).toEqual({
        ok: true,
        resolvedApprovalId: pendingApprovalId,
      });

      const resolved = handle.context.repos.approvals.getById(pendingApprovalId);
      expect(resolved?.status).toBe('APPROVED');

      // Verify project Telegram chat ID is wired cleanly
      expect(handle.context.repos.projects.getById(seededProjectId)?.telegramChatId).toBe(
        'proj-tg-chat-99',
      );
    },
  );

  it(
    'enforces CSWSH Origin validation on /ws and closes daemon cleanly if main() start fails',
    { timeout: 15_000 },
    async () => {
      const handle = await createDaemonServer({
        config: {
          dbPath: ':memory:',
          port: 0,
          corsOrigins: ['http://127.0.0.1:3000'],
        },
        embeddingService: new EmbeddingService(),
      });
      handles.push(handle);
      const { port } = await handle.start();

      const attemptWsUpgrade = (origin?: string) =>
        new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
          const req = http.request({
            host: '127.0.0.1',
            port,
            path: '/ws',
            method: 'GET',
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
              ...(origin !== undefined ? { Origin: origin } : {}),
            },
          });

          req.on('upgrade', (res, socket) => {
            socket.destroy();
            resolve({ statusCode: res.statusCode ?? 101, body: '' });
          });

          req.on('response', (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => {
              resolve({ statusCode: res.statusCode ?? 0, body });
            });
          });

          req.on('error', reject);
          req.end();
        });

      const evilRes = await attemptWsUpgrade('http://evil.example');
      expect(evilRes.statusCode).toBe(403);
      expect(JSON.parse(evilRes.body)).toEqual({ error: 'Forbidden WebSocket origin' });

      const allowedRes = await attemptWsUpgrade('http://127.0.0.1:3000');
      expect(allowedRes.statusCode).toBe(101);

      const cliRes = await attemptWsUpgrade(undefined);
      expect(cliRes.statusCode).toBe(101);

      await handle.close();

      // Verify main() closes the daemon cleanly (releasing DB lock on Windows) if handle.start() fails (EADDRINUSE)
      const blocker = createServer();
      await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
      const blockerAddr = blocker.address();
      const occupiedPort =
        blockerAddr && typeof blockerAddr === 'object' ? blockerAddr.port : 0;

      const tempDir = mkdtempSync(join(tmpdir(), 'myaioffice-main-fail-'));
      tempDirs.push(tempDir);
      const dbPath = join(tempDir, 'fail-cleanup.db');

      const prevHost = process.env.MYAIOFFICE_HOST;
      const prevPort = process.env.MYAIOFFICE_PORT;
      const prevDbPath = process.env.MYAIOFFICE_DB_PATH;
      process.env.MYAIOFFICE_HOST = '127.0.0.1';
      process.env.MYAIOFFICE_PORT = String(occupiedPort);
      process.env.MYAIOFFICE_DB_PATH = dbPath;

      try {
        await expect(main()).rejects.toThrow();
        // On Windows an unclosed SQLite handle would keep fail-cleanup.db locked; removing it proves close() ran!
        rmSync(dbPath, { force: true });
      } finally {
        if (prevHost === undefined) delete process.env.MYAIOFFICE_HOST;
        else process.env.MYAIOFFICE_HOST = prevHost;
        if (prevPort === undefined) delete process.env.MYAIOFFICE_PORT;
        else process.env.MYAIOFFICE_PORT = prevPort;
        if (prevDbPath === undefined) delete process.env.MYAIOFFICE_DB_PATH;
        else process.env.MYAIOFFICE_DB_PATH = prevDbPath;
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    },
  );
});
