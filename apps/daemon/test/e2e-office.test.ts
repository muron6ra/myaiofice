import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { LanguageModelV1CallOptions, LanguageModelV1Prompt, LanguageModelV1StreamPart } from '@ai-sdk/provider';
import {
  CliAgentRunner,
  EmbeddingService,
  HybridRrfStore,
  ModelRegistry,
  estimateTokens,
  type CliProcessCall,
  type CliProcessOutput,
} from '@myaioffice/core';
import {
  AgentProfileSchema,
  ApprovalRequestSchema,
  CliBackendStatusSchema,
  PostMessageResponseSchema,
  ProjectConfigSchema,
  SubtaskNodeSchema,
  TaskDiffResponseSchema,
  TaskRunSchema,
  ThreadRecordSchema,
  TokenMetricsSummarySchema,
  type AgentProfile,
  type MessageRecord,
  type WsServerEvent,
} from '@myaioffice/shared';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonServer, type DaemonServerHandle } from '../src/index.js';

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
    timeoutMs = 20_000,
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

async function subscribeProjectWs(
  port: number,
  projectId: string,
  recorders: WsClientRecorder[],
): Promise<WsClientRecorder> {
  const wsClient = await connectWsClient(`ws://127.0.0.1:${port}/ws`);
  recorders.push(wsClient);

  const pingTs = Math.floor(Math.random() * 1_000_000) + 1;
  wsClient.ws.send(JSON.stringify({ type: 'subscribe_project', projectId }));
  wsClient.ws.send(JSON.stringify({ type: 'ping', timestamp: pingTs }));
  await wsClient.waitForFrame((f) => f.type === 'pong' && f.timestamp === pingTs);
  return wsClient;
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

function estimatePromptInputTokens(prompt: LanguageModelV1Prompt): number {
  let chars = 0;
  for (const msg of prompt) {
    if (msg.role === 'system') {
      chars += msg.content.length + 16;
    } else {
      chars += JSON.stringify(msg.content).length + 16;
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

describe('MyAiOffice Full-Stack E2E Office Verification', () => {
  const handles: DaemonServerHandle[] = [];
  const wsClients: WsClientRecorder[] = [];
  const tempDirs: string[] = [];
  const httpServers: http.Server[] = [];

  async function createTempGitRepo(name = 'e2e-repo'): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), `myaioffice-${name}-`));
    tempDirs.push(dir);
    await git(dir, 'init', '-b', 'main');
    await git(dir, 'config', 'user.name', 'Test User');
    await git(dir, 'config', 'user.email', 'test@example.com');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name, version: '1.0.0', type: 'module' }, null, 2),
      'utf8',
    );
    writeFileSync(join(dir, 'README.md'), `# ${name}\n`, 'utf8');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-m', 'initial commit');
    return dir;
  }

  async function startBootedDaemon(options: {
    modelRegistry?: ModelRegistry;
  } = {}): Promise<{ handle: DaemonServerHandle; baseUrl: string; port: number }> {
    const handle = await createDaemonServer({
      config: { dbPath: ':memory:', port: 0 },
      modelRegistry: options.modelRegistry,
      embeddingService: new EmbeddingService(),
    });
    handles.push(handle);
    const { port } = await handle.start();
    return { handle, port, baseUrl: `http://127.0.0.1:${port}` };
  }

  afterEach(async () => {
    while (wsClients.length > 0) {
      await wsClients.pop()!.close().catch(() => {});
    }
    while (handles.length > 0) {
      await handles.pop()!.close().catch(() => {});
    }
    while (httpServers.length > 0) {
      const srv = httpServers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it(
    'Scenario 1: multi-project creation & strict isolation across agents, threads, approvals, and HybridRrfStore',
    { timeout: 30_000 },
    async () => {
      const repoA = await createTempGitRepo('repo-alpha');
      const repoB = await createTempGitRepo('repo-beta');

      const mockRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.mock`,
            modelId: agent.model,
            doStream: async () => ({
              rawCall: { rawPrompt: null, rawSettings: {} },
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'tool-call',
                    toolCallType: 'function',
                    toolCallId: 'tc-push-iso',
                    toolName: 'run_command',
                    args: JSON.stringify({ command: 'git push origin main' }),
                  },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { promptTokens: 50, completionTokens: 15 },
                  },
                ],
                initialDelayInMs: null,
                chunkDelayInMs: null,
              }),
            }),
          }),
      });

      const { handle, baseUrl } = await startBootedDaemon({ modelRegistry: mockRegistry });

      const projARes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Project Alpha', rootPath: repoA }),
      });
      expect(projARes.status).toBe(201);
      const projectA = ProjectConfigSchema.parse(projARes.body);

      const projBRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Project Beta', rootPath: repoB }),
      });
      expect(projBRes.status).toBe(201);
      const projectB = ProjectConfigSchema.parse(projBRes.body);

      // Project-specific custom specialists
      const alphaSpecRes = await fetchJson<unknown>(`${baseUrl}/api/agents`, {
        method: 'POST',
        body: JSON.stringify({
          projectId: projectA.id,
          slug: '@alpha-spec',
          name: 'Alpha Specialist',
          roleKind: 'specialist',
          systemPrompt: 'Alpha only',
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          builtinTools: ['run_command', 'complete_subtask'],
        }),
      });
      expect(alphaSpecRes.status).toBe(201);
      const alphaSpec = AgentProfileSchema.parse(alphaSpecRes.body);

      const betaSpecRes = await fetchJson<unknown>(`${baseUrl}/api/agents`, {
        method: 'POST',
        body: JSON.stringify({
          projectId: projectB.id,
          slug: '@beta-spec',
          name: 'Beta Specialist',
          roleKind: 'specialist',
          systemPrompt: 'Beta only',
          provider: 'openai',
          model: 'gpt-4o',
          builtinTools: ['run_command', 'complete_subtask'],
        }),
      });
      expect(betaSpecRes.status).toBe(201);
      const betaSpec = AgentProfileSchema.parse(betaSpecRes.body);

      // Assert GET /api/agents?projectId=... strictly isolates projects
      const agentsARes = await fetchJson<unknown[]>(`${baseUrl}/api/agents?projectId=${projectA.id}`);
      const agentsBRes = await fetchJson<unknown[]>(`${baseUrl}/api/agents?projectId=${projectB.id}`);
      const agentsA = agentsARes.body.map((a) => AgentProfileSchema.parse(a));
      const agentsB = agentsBRes.body.map((a) => AgentProfileSchema.parse(a));

      expect(agentsA.some((a) => a.id === alphaSpec.id)).toBe(true);
      expect(agentsA.some((a) => a.id === betaSpec.id)).toBe(false);
      expect(agentsA.every((a) => a.projectId === projectA.id)).toBe(true);

      expect(agentsB.some((a) => a.id === betaSpec.id)).toBe(true);
      expect(agentsB.some((a) => a.id === alphaSpec.id)).toBe(false);
      expect(agentsB.every((a) => a.projectId === projectB.id)).toBe(true);

      // Project-scoped threads
      const threadARes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: projectA.id, title: 'Alpha Thread' }),
      });
      const threadBRes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: projectB.id, title: 'Beta Thread' }),
      });
      const threadA = ThreadRecordSchema.parse(threadARes.body);
      const threadB = ThreadRecordSchema.parse(threadBRes.body);

      const threadsARes = await fetchJson<unknown[]>(`${baseUrl}/api/threads?projectId=${projectA.id}`);
      const threadsBRes = await fetchJson<unknown[]>(`${baseUrl}/api/threads?projectId=${projectB.id}`);
      const threadsA = threadsARes.body.map((t) => ThreadRecordSchema.parse(t));
      const threadsB = threadsBRes.body.map((t) => ThreadRecordSchema.parse(t));

      expect(threadsA.map((t) => t.id)).toEqual([threadA.id]);
      expect(threadsB.map((t) => t.id)).toEqual([threadB.id]);

      // Trigger approval in projectA only and verify GET /api/approvals?projectId=... isolation
      const msgARes = await fetchJson<unknown>(`${baseUrl}/api/threads/${threadA.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: '/gorev @alpha-spec attempt remote push' }),
      });
      expect(msgARes.status).toBe(201);
      const msgADto = PostMessageResponseSchema.parse(msgARes.body);
      expect(msgADto.taskRun).not.toBeNull();
      const pausedA = await handle.context.orchestrator.waitForTask(msgADto.taskRun!.id);
      expect(pausedA.status).toBe('APPROVAL_REQUIRED');

      const approvalsARes = await fetchJson<unknown[]>(
        `${baseUrl}/api/approvals?projectId=${projectA.id}&status=ALL`,
      );
      const approvalsBRes = await fetchJson<unknown[]>(
        `${baseUrl}/api/approvals?projectId=${projectB.id}&status=ALL`,
      );
      const approvalsA = approvalsARes.body.map((a) => ApprovalRequestSchema.parse(a));
      expect(approvalsA).toHaveLength(1);
      expect(approvalsA[0]!.taskRunId).toBe(pausedA.id);
      expect(approvalsBRes.body).toEqual([]);

      // HybridRrfStore isolation check
      const rrfStore = new HybridRrfStore({
        memoryRepo: handle.context.repos.memory,
        embeddingService: new EmbeddingService(),
      });
      await rrfStore.ingestMemory({
        projectId: projectA.id,
        sourceType: 'architecture_note',
        content: 'PhoenixAuthToken uses Ed25519 rotation every 12 hours in Project Alpha.',
      });
      await rrfStore.ingestMemory({
        projectId: projectB.id,
        sourceType: 'architecture_note',
        content: 'QuantumBillingLedger processes double-entry invoices in Project Beta.',
      });

      const searchAForAlpha = await rrfStore.search(projectA.id, 'PhoenixAuthToken rotation', 10);
      expect(searchAForAlpha.length).toBeGreaterThan(0);
      expect(searchAForAlpha.every((r) => r.chunk.projectId === projectA.id)).toBe(true);

      const searchAForBeta = await rrfStore.search(projectA.id, 'QuantumBillingLedger invoices', 10);
      expect(searchAForBeta.every((r) => r.chunk.projectId === projectA.id)).toBe(true);
      expect(searchAForBeta.some((r) => r.chunk.content.includes('QuantumBillingLedger'))).toBe(false);

      const searchBForAlpha = await rrfStore.search(projectB.id, 'PhoenixAuthToken rotation', 10);
      expect(searchBForAlpha.every((r) => r.chunk.projectId === projectB.id)).toBe(true);
      expect(searchBForAlpha.some((r) => r.chunk.content.includes('PhoenixAuthToken'))).toBe(false);

      const searchBForBeta = await rrfStore.search(projectB.id, 'QuantumBillingLedger invoices', 10);
      expect(searchBForBeta.length).toBeGreaterThan(0);
      expect(searchBForBeta.every((r) => r.chunk.projectId === projectB.id)).toBe(true);
    },
  );

  it(
    'Scenario 2: custom specialist + mid-task live model hot-swap via PATCH /api/agents/:id + WS agent_updated + LedgerRepo',
    { timeout: 30_000 },
    async () => {
      const repoPath = await createTempGitRepo('hotswap-repo');
      const observedModels: Array<{ provider: string; model: string }> = [];

      let turn1StartedResolve!: () => void;
      const turn1Started = new Promise<void>((resolve) => {
        turn1StartedResolve = resolve;
      });
      let releaseTurn1Resolve!: () => void;
      const releaseTurn1 = new Promise<void>((resolve) => {
        releaseTurn1Resolve = resolve;
      });
      let turnCounter = 0;

      const mockRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent: AgentProfile) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.mock`,
            modelId: agent.model,
            doStream: async () => {
              turnCounter += 1;
              const currentTurn = turnCounter;
              observedModels.push({ provider: agent.provider, model: agent.model });

              if (currentTurn === 1) {
                const stream = new ReadableStream<LanguageModelV1StreamPart>({
                  async start(controller) {
                    controller.enqueue({
                      type: 'text-delta',
                      textDelta: 'Starting turn 1 on Anthropic...',
                    });
                    controller.enqueue({
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'tc-hs-1',
                      toolName: 'write_file',
                      args: JSON.stringify({
                        path: 'src/hotswap.ts',
                        content: 'export const swapped = true;\n',
                      }),
                    });
                    turn1StartedResolve();
                    await releaseTurn1;
                    controller.enqueue({
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: 120, completionTokens: 30 },
                    });
                    controller.close();
                  },
                });
                return { rawCall: { rawPrompt: null, rawSettings: {} }, stream };
              }

              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-delta', textDelta: 'Completing turn 2 on Ollama...' },
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'tc-hs-2',
                      toolName: 'complete_subtask',
                      args: JSON.stringify({
                        summary: 'Completed after live model hot-swap.',
                        testsPassed: true,
                        testOutputSummary: 'OK',
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: 140, completionTokens: 25 },
                    },
                  ],
                  initialDelayInMs: null,
                  chunkDelayInMs: null,
                }),
              };
            },
          }),
      });

      const { handle, port, baseUrl } = await startBootedDaemon({ modelRegistry: mockRegistry });

      const projRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({ name: 'HotSwap Project', rootPath: repoPath }),
      });
      const project = ProjectConfigSchema.parse(projRes.body);

      const wsClient = await subscribeProjectWs(port, project.id, wsClients);

      // Add custom specialist on Anthropic
      const createSpecRes = await fetchJson<unknown>(`${baseUrl}/api/agents`, {
        method: 'POST',
        body: JSON.stringify({
          projectId: project.id,
          slug: '@systems',
          name: 'Systems Specialist',
          roleKind: 'specialist',
          systemPrompt: 'Systems specialist prompt.',
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          builtinTools: ['read_file', 'write_file', 'complete_subtask'],
        }),
      });
      expect(createSpecRes.status).toBe(201);
      const specialist = AgentProfileSchema.parse(createSpecRes.body);

      const createdWsEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'agent_updated' }>
      >((f) => f.type === 'agent_updated' && (f.agent as AgentProfile)?.id === specialist.id);
      expect(createdWsEvent.agent.provider).toBe('anthropic');

      const threadRes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: project.id, title: 'HotSwap Thread' }),
      });
      const thread = ThreadRecordSchema.parse(threadRes.body);

      const msgRes = await fetchJson<unknown>(`${baseUrl}/api/threads/${thread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: '/gorev @systems write src/hotswap.ts' }),
      });
      expect(msgRes.status).toBe(201);
      const taskId = PostMessageResponseSchema.parse(msgRes.body).taskRun!.id;

      // Wait until turn 1 is actively mid-flight on Anthropic before hot-swapping
      await turn1Started;

      const patchRes = await fetchJson<unknown>(`${baseUrl}/api/agents/${specialist.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          provider: 'ollama',
          model: 'qwen2.5-coder:32b',
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = AgentProfileSchema.parse(patchRes.body);
      expect(patched.provider).toBe('ollama');
      expect(patched.model).toBe('qwen2.5-coder:32b');

      const hotSwapWsEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'agent_updated' }>
      >(
        (f) =>
          f.type === 'agent_updated' &&
          (f.agent as AgentProfile)?.id === specialist.id &&
          (f.agent as AgentProfile)?.provider === 'ollama',
      );
      expect(hotSwapWsEvent.agent.model).toBe('qwen2.5-coder:32b');

      // Release turn 1 so turn 2 starts and picks up Ollama
      releaseTurn1Resolve();

      const completedWsEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'task_state_changed' }>
      >(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'COMPLETED',
      );
      expect(completedWsEvent.taskRun.status).toBe('COMPLETED');
      await handle.context.orchestrator.waitForTask(taskId);

      // Turn 1 executed on Anthropic, Turn 2 executed on Ollama
      expect(observedModels).toEqual([
        { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
        { provider: 'ollama', model: 'qwen2.5-coder:32b' },
      ]);

      const ledgerEntries = handle.context.repos.ledger.listByTask(taskId);
      expect(ledgerEntries).toHaveLength(2);
      expect(ledgerEntries[0]).toMatchObject({
        agentId: specialist.id,
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        inputTokens: 120,
        outputTokens: 30,
      });
      expect(ledgerEntries[1]).toMatchObject({
        agentId: specialist.id,
        provider: 'ollama',
        model: 'qwen2.5-coder:32b',
        inputTokens: 140,
        outputTokens: 25,
        costUsd: 0,
      });

      const metricsRes = await fetchJson<unknown>(`${baseUrl}/api/metrics/tokens?taskRunId=${taskId}`);
      expect(metricsRes.status).toBe(200);
      const metrics = TokenMetricsSummarySchema.parse(metricsRes.body);
      expect(metrics.callCount).toBe(2);
      expect(metrics.totalInputTokens).toBe(260);
      expect(metrics.totalOutputTokens).toBe(55);
      expect(metrics.byAgent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            agentId: specialist.id,
            agentSlug: '@systems',
            callCount: 2,
          }),
        ]),
      );
    },
  );

  it(
    'Scenario 3: @mention zero-LLM direct routing vs Router LLM escalation to Manager DAG planning',
    { timeout: 30_000 },
    async () => {
      const repoPath = await createTempGitRepo('routing-repo');
      let routerCalls = 0;
      let managerCalls = 0;
      let qaCalls = 0;
      let backendCalls = 0;

      const mockRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.mock`,
            modelId: agent.model,
            doGenerate: async () => {
              if (agent.roleKind === 'router') {
                routerCalls += 1;
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'stop',
                  usage: { promptTokens: 45, completionTokens: 20 },
                  text: JSON.stringify({
                    route: 'ESCALATE_MANAGER',
                    reason: 'Multi-part implementation requires Manager DAG',
                  }),
                };
              }
              if (agent.roleKind === 'manager') {
                managerCalls += 1;
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'stop',
                  usage: { promptTokens: 110, completionTokens: 55 },
                  text: JSON.stringify({
                    subtasks: [
                      {
                        key: 'be',
                        assignedAgentSlug: '@backend',
                        title: 'Implement service module',
                        acceptanceCriteria: 'Create service.ts',
                        dependsOnKeys: [],
                      },
                      {
                        key: 'qa',
                        assignedAgentSlug: '@qa',
                        title: 'Verify service module',
                        acceptanceCriteria: 'Verify service.ts',
                        dependsOnKeys: ['be'],
                      },
                    ],
                  }),
                };
              }
              throw new Error(`Unexpected doGenerate for ${agent.slug}`);
            },
            doStream: async () => {
              if (agent.slug === '@qa') {
                qaCalls += 1;
              } else if (agent.slug === '@backend') {
                backendCalls += 1;
              }
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: `tc-${agent.slug}-${qaCalls + backendCalls}`,
                      toolName: 'complete_subtask',
                      args: JSON.stringify({
                        summary: `${agent.slug} completed cleanly.`,
                        testsPassed: true,
                        testOutputSummary: 'GREEN',
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: 70, completionTokens: 20 },
                    },
                  ],
                  initialDelayInMs: null,
                  chunkDelayInMs: null,
                }),
              };
            },
          }),
      });

      const { handle, port, baseUrl } = await startBootedDaemon({ modelRegistry: mockRegistry });
      const projRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Routing Project', rootPath: repoPath }),
      });
      const project = ProjectConfigSchema.parse(projRes.body);
      const wsClient = await subscribeProjectWs(port, project.id, wsClients);

      const threadRes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: project.id, title: 'Routing Thread' }),
      });
      const thread = ThreadRecordSchema.parse(threadRes.body);

      // Part A: @qa direct mention -> ZERO Router LLM calls
      const directMsgRes = await fetchJson<unknown>(`${baseUrl}/api/threads/${thread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: '/gorev @qa please verify the repository health checks' }),
      });
      expect(directMsgRes.status).toBe(201);
      const directTask = PostMessageResponseSchema.parse(directMsgRes.body).taskRun!;
      const directSettled = await handle.context.orchestrator.waitForTask(directTask.id);
      expect(directSettled.status).toBe('COMPLETED');

      expect(routerCalls).toBe(0);
      expect(managerCalls).toBe(0);
      expect(qaCalls).toBe(1);

      // Part B: Multi-part request without @ -> Router LLM escalates to Manager DAG
      const escalatedMsgRes = await fetchJson<unknown>(`${baseUrl}/api/threads/${thread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Build the billing service module and then run full QA verification.',
        }),
      });
      expect(escalatedMsgRes.status).toBe(201);
      const escalatedTask = PostMessageResponseSchema.parse(escalatedMsgRes.body).taskRun!;
      expect(escalatedTask.status).toBe('PLANNING');

      const escalatedSettled = await handle.context.orchestrator.waitForTask(escalatedTask.id);
      expect(escalatedSettled.status).toBe('COMPLETED');

      expect(routerCalls).toBe(1);
      expect(managerCalls).toBe(1);
      expect(backendCalls).toBe(1);
      expect(qaCalls).toBe(2);

      const subtasksRes = await fetchJson<{ taskRun: unknown; subtasks: unknown[] }>(
        `${baseUrl}/api/tasks/${escalatedTask.id}`,
      );
      expect(subtasksRes.status).toBe(200);
      const subtasks = subtasksRes.body.subtasks.map((s) => SubtaskNodeSchema.parse(s));
      expect(subtasks).toHaveLength(2);
      expect(subtasks.every((s) => s.status === 'COMPLETED')).toBe(true);

      // Verify Router ledger entry recorded and cost_updated WS event emitted
      const routerAgent = handle.context.repos.agents.getBySlug(project.id, '@router')!;
      const projectLedger = handle.context.repos.ledger.listByProject(project.id);
      expect(projectLedger.some((e) => e.agentId === routerAgent.id && e.taskRunId === null)).toBe(
        true,
      );
      expect(
        wsClient.events.some(
          (e) =>
            e.type === 'cost_updated' &&
            (e.entry as { agentId?: string })?.agentId === routerAgent.id,
        ),
      ).toBe(true);
    },
  );

  it(
    'Scenario 4: 55+ message thread bounded memory token cap via RollingSummarizer + ContextAssembler + prompt caching',
    { timeout: 30_000 },
    async () => {
      const repoPath = await createTempGitRepo('memory-cap-repo');
      let observedPrompt: LanguageModelV1Prompt | null = null;
      let observedInputTokens = 0;

      const mockRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.mock`,
            modelId: agent.model,
            doGenerate: async () => {
              if (agent.roleKind === 'router') {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'stop',
                  usage: { promptTokens: 40, completionTokens: 15 },
                  text: JSON.stringify({
                    route: 'DIRECT_REPLY',
                    reason: 'Quick acknowledgement',
                    directReply: 'Acknowledged, thread summarized.',
                  }),
                };
              }
              throw new Error(`Unexpected doGenerate for ${agent.slug}`);
            },
            doStream: async (options: LanguageModelV1CallOptions) => {
              observedPrompt = options.prompt;
              const promptTokens = estimatePromptInputTokens(options.prompt);
              observedInputTokens = promptTokens;
              const firstSystem = options.prompt[0];
              const staticChars = firstSystem?.role === 'system' ? firstSystem.content.length : 0;
              const cachedRead = Math.max(10, Math.floor(staticChars / 4));
              const uncached = Math.max(1, promptTokens - cachedRead);

              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'tc-mem-done',
                      toolName: 'complete_subtask',
                      args: JSON.stringify({
                        summary: 'Bounded context verified cleanly.',
                        testsPassed: true,
                        testOutputSummary: 'OK',
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: uncached, completionTokens: 20 },
                      providerMetadata: {
                        anthropic: {
                          cacheReadInputTokens: cachedRead,
                          cacheCreationInputTokens: 0,
                        },
                      },
                    },
                  ],
                  initialDelayInMs: null,
                  chunkDelayInMs: null,
                }),
              };
            },
          }),
      });

      const { handle, baseUrl } = await startBootedDaemon({ modelRegistry: mockRegistry });
      const projRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Bounded Memory Project', rootPath: repoPath }),
      });
      const project = ProjectConfigSchema.parse(projRes.body);

      const threadRes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: project.id, title: 'Long Thread' }),
      });
      const thread = ThreadRecordSchema.parse(threadRes.body);

      // Seed 54 main_chat messages (~200 chars each => ~2700+ tokens if re-sent raw)
      for (let i = 1; i <= 54; i += 1) {
        handle.context.repos.messages.append({
          threadId: thread.id,
          senderType: i % 2 === 1 ? 'user' : 'agent',
          visibility: 'main_chat',
          content: `Historical discussion turn #${i}: decided module boundary, validation schema, retry backoff policy, and cache key format for subsystem-${i}.`,
        });
      }

      // 55th message via REST -> DIRECT_REPLY -> triggers RollingSummarizer.maybeSummarizeThread()
      const triggerSummaryRes = await fetchJson<unknown>(
        `${baseUrl}/api/threads/${thread.id}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({ content: 'Status check before next implementation turn?' }),
        },
      );
      expect(triggerSummaryRes.status).toBe(201);

      const updatedThread = handle.context.repos.threads.getById(thread.id)!;
      expect(updatedThread.rollingSummary.length).toBeGreaterThan(0);
      expect(updatedThread.summarizedUpToMsgId).not.toBeNull();

      // Configure @backend with Anthropic + tight maxContextTokens=1800 to prove non-linear cap
      const backend = handle.context.repos.agents.getBySlug(project.id, '@backend')!;
      const tightBudget = 1800;
      const patchRes = await fetchJson<unknown>(`${baseUrl}/api/agents/${backend.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          maxContextTokens: tightBudget,
        }),
      });
      expect(patchRes.status).toBe(200);

      // Execute a task turn in the 56+ message thread
      const taskMsgRes = await fetchJson<unknown>(`${baseUrl}/api/threads/${thread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: '/gorev @backend summarize key constraints and finish check' }),
      });
      expect(taskMsgRes.status).toBe(201);
      const taskId = PostMessageResponseSchema.parse(taskMsgRes.body).taskRun!.id;

      const settled = await handle.context.orchestrator.waitForTask(taskId);
      expect(settled.status).toBe('COMPLETED');

      // Verify prompt sent to LLM is strictly bounded (NOT 55+ messages) & includes rolling summary + cacheControl
      expect(observedPrompt).not.toBeNull();
      const nonSystemMessages = observedPrompt!.filter((m) => m.role !== 'system');
      expect(nonSystemMessages.length).toBeLessThanOrEqual(8);

      const systemMessages = observedPrompt!.filter((m) => m.role === 'system');
      expect(systemMessages.length).toBeGreaterThanOrEqual(2);
      expect(systemMessages[0]?.providerMetadata?.anthropic).toEqual({
        cacheControl: { type: 'ephemeral' },
      });
      const combinedSystemText = systemMessages.map((m) => m.content).join('\n');
      expect(combinedSystemText).toContain('Conversation Rolling Summary');

      // Verify token_ledger and /api/metrics/tokens show bounded inputTokens < maxContextTokens & cache accounting
      expect(observedInputTokens).toBeLessThanOrEqual(tightBudget);
      const ledgerRows = handle.context.repos.ledger.listByTask(taskId);
      expect(ledgerRows).toHaveLength(1);
      expect(ledgerRows[0]!.inputTokens).toBeLessThanOrEqual(tightBudget);
      expect(ledgerRows[0]!.cachedInputTokens).toBeGreaterThan(0);

      const metricsRes = await fetchJson<unknown>(`${baseUrl}/api/metrics/tokens?taskRunId=${taskId}`);
      expect(metricsRes.status).toBe(200);
      const metrics = TokenMetricsSummarySchema.parse(metricsRes.body);
      expect(metrics.totalInputTokens).toBeLessThanOrEqual(tightBudget);
      expect(metrics.totalCachedInputTokens).toBeGreaterThan(0);
      expect(metrics.cacheHitRatio).toBeGreaterThan(0);
      expect(estimateTokens(updatedThread.rollingSummary)).toBeGreaterThan(0);
    },
  );

  it(
    'Scenario 5: parallel specialist worktrees + ask_agent discussion_message + real test run + local merge leaving main clean',
    { timeout: 35_000 },
    async () => {
      const repoPath = await createTempGitRepo('parallel-repo');
      const mainShaBefore = await git(repoPath, 'rev-parse', 'main');
      const mainCountBefore = await git(repoPath, 'rev-list', '--count', 'main');

      let backendTurn = 0;
      let frontendTurn = 0;

      const mockRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.mock`,
            modelId: agent.model,
            doGenerate: async () => {
              if (agent.roleKind === 'router') {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'stop',
                  usage: { promptTokens: 40, completionTokens: 15 },
                  text: JSON.stringify({
                    route: 'ESCALATE_MANAGER',
                    reason: 'Parallel backend and frontend work needed',
                  }),
                };
              }
              if (agent.roleKind === 'manager') {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'stop',
                  usage: { promptTokens: 120, completionTokens: 60 },
                  text: JSON.stringify({
                    subtasks: [
                      {
                        key: 'api',
                        assignedAgentSlug: '@backend',
                        title: 'Build API helper',
                        acceptanceCriteria: 'Create src/api.mjs and test it',
                        dependsOnKeys: [],
                      },
                      {
                        key: 'ui',
                        assignedAgentSlug: '@frontend',
                        title: 'Build UI helper',
                        acceptanceCriteria: 'Create src/ui.mjs and test it',
                        dependsOnKeys: [],
                      },
                    ],
                  }),
                };
              }
              if (agent.slug === '@frontend') {
                // DiscussionRoom ask_agent reply
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'stop',
                  usage: { promptTokens: 65, completionTokens: 20 },
                  text: 'Export `greet(name)` returning `Hello, ${name}`.',
                };
              }
              throw new Error(`Unexpected doGenerate for ${agent.slug}`);
            },
            doStream: async () => {
              if (agent.slug === '@backend') {
                backendTurn += 1;
                if (backendTurn === 1) {
                  return {
                    rawCall: { rawPrompt: null, rawSettings: {} },
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallType: 'function',
                          toolCallId: 'be-ask-1',
                          toolName: 'ask_agent',
                          args: JSON.stringify({
                            targetAgentSlug: '@frontend',
                            question: 'What exact greet() return format does UI expect?',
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
                if (backendTurn === 2) {
                  return {
                    rawCall: { rawPrompt: null, rawSettings: {} },
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallType: 'function',
                          toolCallId: 'be-write-2',
                          toolName: 'write_file',
                          args: JSON.stringify({
                            path: 'src/api.mjs',
                            content: 'export function greet(name) {\n  return `Hello, ${name}`;\n}\n',
                          }),
                        },
                        {
                          type: 'finish',
                          finishReason: 'tool-calls',
                          usage: { promptTokens: 100, completionTokens: 25 },
                        },
                      ],
                      initialDelayInMs: null,
                      chunkDelayInMs: null,
                    }),
                  };
                }
                if (backendTurn === 3) {
                  return {
                    rawCall: { rawPrompt: null, rawSettings: {} },
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallType: 'function',
                          toolCallId: 'be-test-3',
                          toolName: 'run_command',
                          args: JSON.stringify({
                            command:
                              'node -e "import(\'./src/api.mjs\').then(m => { if (m.greet(\'Office\') !== \'Hello, Office\') process.exit(1); console.log(\'API_TEST_OK\'); })"',
                          }),
                        },
                        {
                          type: 'finish',
                          finishReason: 'tool-calls',
                          usage: { promptTokens: 105, completionTokens: 25 },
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
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'be-done-4',
                        toolName: 'complete_subtask',
                        args: JSON.stringify({
                          summary: 'Implemented and tested src/api.mjs.',
                          testsPassed: true,
                          testOutputSummary: 'API_TEST_OK',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 110, completionTokens: 20 },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }

              if (agent.slug === '@frontend') {
                frontendTurn += 1;
                if (frontendTurn === 1) {
                  return {
                    rawCall: { rawPrompt: null, rawSettings: {} },
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallType: 'function',
                          toolCallId: 'fe-write-1',
                          toolName: 'write_file',
                          args: JSON.stringify({
                            path: 'src/ui.mjs',
                            content: 'export function formatBadge(label) {\n  return `[${label}]`;\n}\n',
                          }),
                        },
                        {
                          type: 'finish',
                          finishReason: 'tool-calls',
                          usage: { promptTokens: 85, completionTokens: 25 },
                        },
                      ],
                      initialDelayInMs: null,
                      chunkDelayInMs: null,
                    }),
                  };
                }
                if (frontendTurn === 2) {
                  return {
                    rawCall: { rawPrompt: null, rawSettings: {} },
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallType: 'function',
                          toolCallId: 'fe-test-2',
                          toolName: 'run_command',
                          args: JSON.stringify({
                            command:
                              'node -e "import(\'./src/ui.mjs\').then(m => { if (m.formatBadge(\'MVP\') !== \'[MVP]\') process.exit(1); console.log(\'UI_TEST_OK\'); })"',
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
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'fe-done-3',
                        toolName: 'complete_subtask',
                        args: JSON.stringify({
                          summary: 'Implemented and tested src/ui.mjs.',
                          testsPassed: true,
                          testOutputSummary: 'UI_TEST_OK',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 95, completionTokens: 20 },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }

              throw new Error(`Unexpected doStream for ${agent.slug}`);
            },
          }),
      });

      const { handle, port, baseUrl } = await startBootedDaemon({ modelRegistry: mockRegistry });
      const projRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Parallel Project', rootPath: repoPath }),
      });
      const project = ProjectConfigSchema.parse(projRes.body);
      const wsClient = await subscribeProjectWs(port, project.id, wsClients);

      const threadRes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: project.id, title: 'Parallel Thread' }),
      });
      const thread = ThreadRecordSchema.parse(threadRes.body);

      const msgRes = await fetchJson<unknown>(`${baseUrl}/api/threads/${thread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Build API and UI greeting modules in parallel and verify both.',
        }),
      });
      expect(msgRes.status).toBe(201);
      const taskRun = PostMessageResponseSchema.parse(msgRes.body).taskRun!;

      const completed = await handle.context.orchestrator.waitForTask(taskRun.id);
      expect(completed.status).toBe('COMPLETED');
      expect(completed.taskBranch).toBe(`ai-office/task-${taskRun.id}`);

      // Verify both subtasks ran in distinct .ai-office/worktrees/* paths
      const runningWorktrees = wsClient.events
        .filter(
          (e) =>
            e.type === 'subtask_updated' &&
            (e.subtask as { status?: string; worktreePath?: string | null })?.status === 'RUNNING' &&
            typeof (e.subtask as { worktreePath?: string | null })?.worktreePath === 'string',
        )
        .map((e) => (e.subtask as { id: string; worktreePath: string }).worktreePath);
      const uniqueWorktrees = new Set(runningWorktrees);
      expect(uniqueWorktrees.size).toBe(2);
      for (const wtPath of uniqueWorktrees) {
        expect(wtPath.replace(/\\/g, '/')).toContain('.ai-office/worktrees/');
      }

      // Verify discussion_message WS events & internal_discussion persistence (excluded from main_chat)
      const wsDiscussions = wsClient.events.filter((e) => e.type === 'discussion_message');
      expect(wsDiscussions.length).toBeGreaterThanOrEqual(2);

      const discRes = await fetchJson<MessageRecord[]>(
        `${baseUrl}/api/threads/${thread.id}/messages?visibility=internal_discussion`,
      );
      expect(discRes.status).toBe(200);
      expect(discRes.body).toHaveLength(2);
      expect(discRes.body[0]!.content).toContain('What exact greet() return format');
      expect(discRes.body[1]!.content).toContain('Export `greet(name)`');

      const mainChatRes = await fetchJson<MessageRecord[]>(
        `${baseUrl}/api/threads/${thread.id}/messages?visibility=main_chat`,
      );
      expect(mainChatRes.body.every((m) => m.visibility === 'main_chat')).toBe(true);

      // Verify merged files exist on ai-office/task-<id> via GET /api/tasks/:id/diff
      const diffRes = await fetchJson<unknown>(`${baseUrl}/api/tasks/${taskRun.id}/diff`);
      expect(diffRes.status).toBe(200);
      const diff = TaskDiffResponseSchema.parse(diffRes.body);
      expect(diff.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'src/api.mjs', status: 'added' }),
          expect.objectContaining({ path: 'src/ui.mjs', status: 'added' }),
        ]),
      );

      // Verify main branch & root working tree remain completely untouched
      expect(existsSync(join(repoPath, 'src/api.mjs'))).toBe(false);
      expect(existsSync(join(repoPath, 'src/ui.mjs'))).toBe(false);
      expect(await git(repoPath, 'status', '--porcelain')).toBe('');
      expect(await git(repoPath, 'rev-list', '--count', 'main')).toBe(mainCountBefore);
      expect(await git(repoPath, 'rev-parse', 'main')).toBe(mainShaBefore);
    },
  );

  it(
    'Scenario 6: PolicyGate non-bypassability with CircuitBreaker disabled + Webhook notification + Diff inspection + Approval reject & approve',
    { timeout: 30_000 },
    async () => {
      const repoPath = await createTempGitRepo('policy-repo');

      // Real local HTTP server receiving OfficeNotifier webhook payloads
      const webhookPayloads: Array<Record<string, unknown>> = [];
      const webhookServer = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          try {
            webhookPayloads.push(JSON.parse(body) as Record<string, unknown>);
          } catch {
            // ignore
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      httpServers.push(webhookServer);
      await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', () => resolve()));
      const hookAddr = webhookServer.address();
      const hookPort = hookAddr && typeof hookAddr === 'object' ? hookAddr.port : 0;

      let backendTurn = 0;
      let qaTurn = 0;
      const mockRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.mock`,
            modelId: agent.model,
            doGenerate: async () => {
              if (agent.roleKind === 'router') {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'stop',
                  usage: { promptTokens: 35, completionTokens: 15 },
                  text: JSON.stringify({
                    route: 'ESCALATE_MANAGER',
                    reason: 'Implementation followed by gated verification push',
                  }),
                };
              }
              if (agent.roleKind === 'manager') {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'stop',
                  usage: { promptTokens: 90, completionTokens: 45 },
                  text: JSON.stringify({
                    subtasks: [
                      {
                        key: 'impl',
                        assignedAgentSlug: '@backend',
                        title: 'Implement guarded module',
                        acceptanceCriteria: 'Create src/guarded.ts',
                        dependsOnKeys: [],
                      },
                      {
                        key: 'push',
                        assignedAgentSlug: '@qa',
                        title: 'Verify and push guarded module',
                        acceptanceCriteria: 'Run checks and push',
                        dependsOnKeys: ['impl'],
                      },
                    ],
                  }),
                };
              }
              throw new Error(`Unexpected doGenerate for ${agent.slug}`);
            },
            doStream: async () => {
              if (agent.slug === '@backend') {
                backendTurn += 1;
                if (backendTurn === 1) {
                  return {
                    rawCall: { rawPrompt: null, rawSettings: {} },
                    stream: simulateReadableStream({
                      chunks: [
                        {
                          type: 'tool-call',
                          toolCallType: 'function',
                          toolCallId: 'pg-write-1',
                          toolName: 'write_file',
                          args: JSON.stringify({
                            path: 'src/guarded.ts',
                            content: 'export const guarded = "v1";\n',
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
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'pg-impl-done',
                        toolName: 'complete_subtask',
                        args: JSON.stringify({
                          summary: 'Implemented src/guarded.ts on task branch.',
                          testsPassed: true,
                          testOutputSummary: 'IMPL_OK',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 70, completionTokens: 15 },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }

              qaTurn += 1;
              if (qaTurn === 1) {
                // Trigger 1x failure so test toggles CB to 'disabled' via PATCH /api/tasks/:id/circuit-breaker
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'pg-fail-2',
                        toolName: 'complete_subtask',
                        args: JSON.stringify({
                          summary: 'Pre-toggle check',
                          testsPassed: false,
                          testOutputSummary: 'ERR_PRE_TOGGLE',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 60, completionTokens: 15 },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }
              if (qaTurn === 2) {
                // With CircuitBreaker disabled, attempt chained test + git push origin main -> PolicyGate MUST still block!
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'pg-chained-push-3',
                        toolName: 'run_command',
                        args: JSON.stringify({
                          command: 'node -e "console.log(\'tests ok\')" && git push origin main',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 90, completionTokens: 20 },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }
              if (qaTurn === 3) {
                // After rejection, request push to feature branch
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'pg-feature-push-4',
                        toolName: 'run_command',
                        args: JSON.stringify({
                          command: 'git push origin ai-office-feature',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 95, completionTokens: 20 },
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
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'pg-done-5',
                      toolName: 'complete_subtask',
                      args: JSON.stringify({
                        summary: 'Completed guarded change after approval.',
                        testsPassed: true,
                        testOutputSummary: 'PASS',
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: 100, completionTokens: 20 },
                    },
                  ],
                  initialDelayInMs: null,
                  chunkDelayInMs: null,
                }),
              };
            },
          }),
      });

      const { handle, port, baseUrl } = await startBootedDaemon({ modelRegistry: mockRegistry });

      // Configure Webhook URL via REST settings route
      const settingsRes = await fetchJson<{ webhookUrl: string | null }>(
        `${baseUrl}/api/settings/notifications`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            webhookUrl: `http://127.0.0.1:${hookPort}/webhook`,
            desktopNotificationsEnabled: false,
          }),
        },
      );
      expect(settingsRes.status).toBe(200);
      expect(settingsRes.body.webhookUrl).toBe(`http://127.0.0.1:${hookPort}/webhook`);

      const projRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'Policy Project',
          rootPath: repoPath,
          defaultCbConfig: {
            mode: 'enabled',
            maxBudgetUsd: 5,
            maxTurns: 30,
            maxDiscussionRounds: 4,
            maxIdenticalFailures: 1,
          },
        }),
      });
      const project = ProjectConfigSchema.parse(projRes.body);
      const wsClient = await subscribeProjectWs(port, project.id, wsClients);

      const threadRes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: project.id, title: 'Policy Thread' }),
      });
      const thread = ThreadRecordSchema.parse(threadRes.body);

      const msgRes = await fetchJson<unknown>(`${baseUrl}/api/threads/${thread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: '/gorev Implement src/guarded.ts, verify, and push' }),
      });
      const taskId = PostMessageResponseSchema.parse(msgRes.body).taskRun!.id;

      // Wait for CIRCUIT_BROKEN, then toggle CircuitBreaker to 'disabled'
      await wsClient.waitForFrame(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'CIRCUIT_BROKEN',
      );

      const cbPatchRes = await fetchJson<unknown>(`${baseUrl}/api/tasks/${taskId}/circuit-breaker`, {
        method: 'PATCH',
        body: JSON.stringify({ mode: 'disabled' }),
      });
      expect(cbPatchRes.status).toBe(200);
      expect(TaskRunSchema.parse(cbPatchRes.body).cbConfig.mode).toBe('disabled');

      // Even with CircuitBreaker disabled, PolicyGate MUST halt on chained `... && git push origin main`
      const approval1Event = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'approval_created' }>
      >((f) => f.type === 'approval_created');
      expect(approval1Event.approval.actionKind).toBe('git_push');

      await wsClient.waitForFrame(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'APPROVAL_REQUIRED',
      );

      // Verify Webhook notification payload was delivered
      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          if (
            webhookPayloads.some(
              (p) =>
                p.eventType === 'approval_created' &&
                p.projectId === project.id &&
                (p.payload as { approval?: { id?: string } })?.approval?.id ===
                  approval1Event.approval.id,
            )
          ) {
            resolve();
            return;
          }
          if (Date.now() - start > 5_000) {
            reject(new Error('Timed out waiting for webhook approval_created payload'));
            return;
          }
          setTimeout(poll, 25);
        };
        poll();
      });

      // Inspect GET /api/tasks/:id/diff
      const diffRes = await fetchJson<unknown>(`${baseUrl}/api/tasks/${taskId}/diff`);
      expect(diffRes.status).toBe(200);
      const diff = TaskDiffResponseSchema.parse(diffRes.body);
      expect(diff.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'src/guarded.ts', status: 'added' }),
        ]),
      );
      expect(diff.diff).toContain('export const guarded = "v1";');

      // Reject first approval -> verifies approved: false rejection path
      const rejectRes = await fetchJson<unknown>(
        `${baseUrl}/api/approvals/${approval1Event.approval.id}/resolve`,
        {
          method: 'POST',
          body: JSON.stringify({
            approved: false,
            reviewerNote: 'Push to feature branch instead of main',
          }),
        },
      );
      expect(rejectRes.status).toBe(200);
      expect(ApprovalRequestSchema.parse(rejectRes.body).status).toBe('REJECTED');

      await wsClient.waitForFrame(
        (f) =>
          f.type === 'approval_resolved' &&
          (f.approval as { id?: string; status?: string })?.id === approval1Event.approval.id &&
          (f.approval as { status?: string })?.status === 'REJECTED',
      );

      // Turn 4 triggers second approval for feature branch push
      const approval2Event = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'approval_created' }>
      >(
        (f) =>
          f.type === 'approval_created' &&
          (f.approval as { id?: string })?.id !== approval1Event.approval.id,
      );

      const approveRes = await fetchJson<unknown>(
        `${baseUrl}/api/approvals/${approval2Event.approval.id}/resolve`,
        {
          method: 'POST',
          body: JSON.stringify({
            approved: true,
            reviewerNote: 'Approved feature branch push',
          }),
        },
      );
      expect(approveRes.status).toBe(200);
      expect(ApprovalRequestSchema.parse(approveRes.body).status).toBe('APPROVED');

      await wsClient.waitForFrame(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'COMPLETED',
      );
      const finalTask = await handle.context.orchestrator.waitForTask(taskId);
      expect(finalTask.status).toBe('COMPLETED');
    },
  );

  it(
    'Scenario 7: circuit breaker 3x identical failure trips CIRCUIT_BROKEN & disabled toggle resumes to COMPLETED',
    { timeout: 30_000 },
    async () => {
      const repoPath = await createTempGitRepo('cb-3x-repo');
      let turn = 0;

      const mockRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.mock`,
            modelId: agent.model,
            doStream: async () => {
              turn += 1;
              if (turn <= 3) {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: `cb-fail-${turn}`,
                        toolName: 'complete_subtask',
                        args: JSON.stringify({
                          summary: `Failure attempt ${turn}`,
                          testsPassed: false,
                          testOutputSummary: 'ERR_E2E_IDENTICAL_TIMEOUT',
                        }),
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 70, completionTokens: 20 },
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
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'cb-pass-4',
                      toolName: 'complete_subtask',
                      args: JSON.stringify({
                        summary: 'Resolved timeout and passed all checks.',
                        testsPassed: true,
                        testOutputSummary: 'ALL_PASS',
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: 90, completionTokens: 20 },
                    },
                  ],
                  initialDelayInMs: null,
                  chunkDelayInMs: null,
                }),
              };
            },
          }),
      });

      const { handle, port, baseUrl } = await startBootedDaemon({ modelRegistry: mockRegistry });
      const projRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'CB 3x Project',
          rootPath: repoPath,
          defaultCbConfig: {
            mode: 'enabled',
            maxBudgetUsd: 5,
            maxTurns: 30,
            maxDiscussionRounds: 4,
            maxIdenticalFailures: 3,
          },
        }),
      });
      const project = ProjectConfigSchema.parse(projRes.body);
      const wsClient = await subscribeProjectWs(port, project.id, wsClients);

      const threadRes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: project.id, title: 'CB Thread' }),
      });
      const thread = ThreadRecordSchema.parse(threadRes.body);

      const msgRes = await fetchJson<unknown>(`${baseUrl}/api/threads/${thread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          content: '/gorev @backend fix flaky test',
          circuitBreakerMode: 'enabled',
        }),
      });
      const taskId = PostMessageResponseSchema.parse(msgRes.body).taskRun!.id;

      // Expect CIRCUIT_BROKEN after 3 identical failures
      await wsClient.waitForFrame(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'CIRCUIT_BROKEN',
      );
      await handle.context.orchestrator.waitForTask(taskId);
      expect(turn).toBe(3);

      const taskSnapshot = await fetchJson<{ taskRun: unknown; subtasks: unknown[] }>(
        `${baseUrl}/api/tasks/${taskId}`,
      );
      expect(TaskRunSchema.parse(taskSnapshot.body.taskRun).status).toBe('CIRCUIT_BROKEN');
      expect(SubtaskNodeSchema.parse(taskSnapshot.body.subtasks[0]).identicalFailureCount).toBe(3);

      // Toggle circuit breaker to disabled -> task resumes automatically and completes
      const toggleRes = await fetchJson<unknown>(`${baseUrl}/api/tasks/${taskId}/circuit-breaker`, {
        method: 'PATCH',
        body: JSON.stringify({ mode: 'disabled' }),
      });
      expect(toggleRes.status).toBe(200);
      expect(TaskRunSchema.parse(toggleRes.body).cbConfig.mode).toBe('disabled');

      await wsClient.waitForFrame(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'COMPLETED',
      );
      const finalTask = await handle.context.orchestrator.waitForTask(taskId);
      expect(finalTask.status).toBe('COMPLETED');
      expect(turn).toBe(4);
    },
  );

  it(
    'Scenario 8: local CLI agent (agy hybrid, reuseSession) --resume delta prompting & PolicyGate enforcement',
    { timeout: 30_000 },
    async () => {
      const repoPath = await createTempGitRepo('cli-agent-repo');
      const cliCalls: CliProcessCall[] = [];
      let cliCallIndex = 0;

      const cliRunner = new CliAgentRunner({
        processRunner: async (call): Promise<CliProcessOutput> => {
          cliCalls.push(call);
          cliCallIndex += 1;

          if (cliCallIndex === 1) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                session_id: 'agy-e2e-session-01',
                result: JSON.stringify({
                  thought: 'Create src/cli-module.ts inside worktree.',
                  toolCalls: [
                    {
                      toolName: 'write_file',
                      args: {
                        path: 'src/cli-module.ts',
                        content: 'export const agyGenerated = true;\n',
                      },
                    },
                  ],
                  finalText: '',
                }),
                usage: { input_tokens: 420, output_tokens: 40 },
              }),
            };
          }

          if (cliCallIndex === 2) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                session_id: 'agy-e2e-session-01',
                result: JSON.stringify({
                  thought: 'Attempt git push to verify PolicyGate enforcement.',
                  toolCalls: [
                    {
                      toolName: 'run_command',
                      args: { command: 'git push origin main' },
                    },
                  ],
                  finalText: '',
                }),
                usage: { input_tokens: 95, output_tokens: 25 },
              }),
            };
          }

          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              session_id: 'agy-e2e-session-01',
              result: JSON.stringify({
                thought: 'Push approved; finalize subtask.',
                toolCalls: [
                  {
                    toolName: 'complete_subtask',
                    args: {
                      summary: 'Created src/cli-module.ts via agy CLI session reuse.',
                      testsPassed: true,
                      testOutputSummary: 'PASSED',
                    },
                  },
                ],
                finalText: 'Completed cleanly.',
              }),
              usage: { input_tokens: 75, output_tokens: 20 },
            }),
          };
        },
      });

      // Use real ModelRegistry cli_agent path with our injected CliAgentRunner
      const cliRegistry = new ModelRegistry({ cliAgentRunner: cliRunner });
      const { handle, port, baseUrl } = await startBootedDaemon({ modelRegistry: cliRegistry });

      // 1. Verify GET /api/system/cli-backends returns CliBackendStatus[]
      const backendsRes = await fetchJson<unknown[]>(`${baseUrl}/api/system/cli-backends`);
      expect(backendsRes.status).toBe(200);
      const backends = CliBackendStatusSchema.array().parse(backendsRes.body);
      const agyStatus = backends.find((b) => b.backend === 'agy');
      expect(agyStatus).toBeDefined();
      expect(agyStatus!.supportsResume).toBe(true);
      expect(agyStatus!.supportsJsonOutput).toBe(true);

      const projRes = await fetchJson<unknown>(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: JSON.stringify({ name: 'CLI Agent Project', rootPath: repoPath }),
      });
      const project = ProjectConfigSchema.parse(projRes.body);
      const wsClient = await subscribeProjectWs(port, project.id, wsClients);

      // 2. Create 'agy' cli_agent specialist via POST /api/agents
      const createCliAgentRes = await fetchJson<unknown>(`${baseUrl}/api/agents`, {
        method: 'POST',
        body: JSON.stringify({
          projectId: project.id,
          slug: '@agy-cli',
          name: 'Agy CLI Specialist',
          roleKind: 'specialist',
          systemPrompt: 'UNIQUE_AGY_STATIC_SYSTEM_PROMPT_MARKER',
          provider: 'cli_agent',
          model: 'agy-cli',
          builtinTools: ['read_file', 'write_file', 'run_command', 'complete_subtask'],
          cliConfig: {
            backend: 'agy',
            executionMode: 'hybrid',
            extraArgs: [],
            reuseSession: true,
            subModel: 'claude-sonnet-4',
            effort: 'medium',
          },
        }),
      });
      expect(createCliAgentRes.status).toBe(201);
      const agyAgent = AgentProfileSchema.parse(createCliAgentRes.body);
      expect(agyAgent.provider).toBe('cli_agent');
      expect(agyAgent.cliConfig?.backend).toBe('agy');

      const threadRes = await fetchJson<unknown>(`${baseUrl}/api/threads`, {
        method: 'POST',
        body: JSON.stringify({ projectId: project.id, title: 'CLI Agent Thread' }),
      });
      const thread = ThreadRecordSchema.parse(threadRes.body);

      const msgRes = await fetchJson<unknown>(`${baseUrl}/api/threads/${thread.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: '/gorev @agy-cli create src/cli-module.ts and push' }),
      });
      expect(msgRes.status).toBe(201);
      const taskId = PostMessageResponseSchema.parse(msgRes.body).taskRun!.id;

      // Turn 2 invokes `git push origin main` -> PolicyGate MUST enforce APPROVAL_REQUIRED
      const approvalEvent = await wsClient.waitForFrame<
        Extract<WsServerEvent, { type: 'approval_created' }>
      >((f) => f.type === 'approval_created');
      expect(approvalEvent.approval.actionKind).toBe('git_push');

      await wsClient.waitForFrame(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'APPROVAL_REQUIRED',
      );

      // Approve and allow Turn 3 to resume session and complete
      const approveRes = await fetchJson<unknown>(
        `${baseUrl}/api/approvals/${approvalEvent.approval.id}/resolve`,
        {
          method: 'POST',
          body: JSON.stringify({ approved: true, reviewerNote: 'Approved CLI push' }),
        },
      );
      expect(approveRes.status).toBe(200);

      await wsClient.waitForFrame(
        (f) =>
          f.type === 'task_state_changed' &&
          (f.taskRun as { id?: string; status?: string })?.id === taskId &&
          (f.taskRun as { status?: string })?.status === 'COMPLETED',
      );
      const completed = await handle.context.orchestrator.waitForTask(taskId);
      expect(completed.status).toBe('COMPLETED');

      // Verify Turn 1 received full context (no --resume), Turn 2 & Turn 3 used --resume <sessionId> + delta prompt
      expect(cliCalls).toHaveLength(3);
      const call1 = cliCalls[0]!;
      const call2 = cliCalls[1]!;
      const call3 = cliCalls[2]!;

      expect(call1.args).not.toContain('--resume');
      expect(call1.args).toContain('--mode');
      expect(call1.args).toContain('plan');
      const prompt1 = call1.args.find((a) => a.startsWith('-p='))!.slice(3);
      expect(prompt1).toContain('UNIQUE_AGY_STATIC_SYSTEM_PROMPT_MARKER');
      expect(prompt1).toContain('[Tool Calling Contract]');

      expect(call2.args).toContain('-c');
      expect(call2.args).not.toContain('--resume');
      const prompt2 = call2.args.find((a) => a.startsWith('-p='))!.slice(3);
      expect(prompt2).not.toContain('UNIQUE_AGY_STATIC_SYSTEM_PROMPT_MARKER');
      expect(prompt2).toContain('ToolResult write_file');
      expect(prompt2).toContain('[Tool Calling Contract Reminder]');

      expect(call3.args).toContain('-c');
      expect(call3.args).not.toContain('--resume');
      const prompt3 = call3.args.find((a) => a.startsWith('-p='))!.slice(3);
      expect(prompt3).not.toContain('UNIQUE_AGY_STATIC_SYSTEM_PROMPT_MARKER');

      // Verify diff & $0 CLI token ledger accounting
      const diffRes = await fetchJson<unknown>(`${baseUrl}/api/tasks/${taskId}/diff`);
      expect(diffRes.status).toBe(200);
      const diff = TaskDiffResponseSchema.parse(diffRes.body);
      expect(diff.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'src/cli-module.ts', status: 'added' }),
        ]),
      );

      const metricsRes = await fetchJson<unknown>(`${baseUrl}/api/metrics/tokens?taskRunId=${taskId}`);
      expect(metricsRes.status).toBe(200);
      const metrics = TokenMetricsSummarySchema.parse(metricsRes.body);
      expect(metrics.callCount).toBe(3);
      expect(metrics.totalCostUsd).toBe(0);
    },
  );
});
