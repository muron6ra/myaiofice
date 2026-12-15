import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV1 } from 'ai/test';
import {
  CliBackendStatusSchema,
  NotificationSettingsSchema,
  OllamaDiscoveryResultSchema,
  PostMessageResponseSchema,
  TaskDiffResponseSchema,
  TokenMetricsSummarySchema,
  type AgentProfile,
  type CliBackendStatus,
  type OllamaDiscoveryResult,
  type WsServerEvent,
} from '@myaioffice/shared';
import {
  EmbeddingService,
  LlmGateway,
  McpHub,
  ModelRegistry,
  OfficeDatabase,
  OfficeOrchestrator,
  createRepositories,
} from '@myaioffice/core';
import type { DaemonContext, NotifierInterface, StreamHubInterface } from '../src/types.js';
import { registerRoutes } from '../src/routes/index.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

describe('Daemon Fastify REST routes', () => {
  const openApps: FastifyInstance[] = [];
  const openDbs: OfficeDatabase[] = [];
  const tempDirs: string[] = [];

  async function createTempGitRepo(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'myaioffice-routes-test-'));
    tempDirs.push(dir);
    await git(dir, 'init', '-b', 'main');
    await git(dir, 'config', 'user.name', 'Test User');
    await git(dir, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(dir, 'README.md'), '# Routes Test Repo\n', 'utf8');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-m', 'initial commit');
    return dir;
  }

  async function createHarness(options?: {
    onModelCall?: (agent: AgentProfile) => Promise<unknown>;
    initialBotToken?: string | null;
    discoverCliBackends?: () => Promise<CliBackendStatus[]>;
    discoverOllamaModels?: () => Promise<OllamaDiscoveryResult>;
  }) {
    const db = new OfficeDatabase(':memory:');
    openDbs.push(db);
    const repos = createRepositories(db);

    const registry = new ModelRegistry({
      customLanguageModelFactory: (agent) =>
        new MockLanguageModelV1({
          provider: `${agent.provider}.mock`,
          modelId: agent.model,
          doGenerate: async () => {
            if (options?.onModelCall) {
              return (await options.onModelCall(agent)) as any;
            }
            if (agent.roleKind === 'router') {
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                finishReason: 'stop',
                usage: { promptTokens: 20, completionTokens: 15 },
                text: JSON.stringify({
                  route: 'DIRECT_REPLY',
                  reason: 'Simple greeting',
                  directReply: 'Hello from router!',
                }),
              };
            }
            return {
              rawCall: { rawPrompt: null, rawSettings: {} },
              finishReason: 'stop',
              usage: { promptTokens: 30, completionTokens: 20 },
              text: `Handled by ${agent.slug}`,
              toolCalls: [
                {
                  toolCallType: 'function',
                  toolCallId: `tc-${Date.now()}`,
                  toolName: 'complete_subtask',
                  args: JSON.stringify({ resultSummary: `Completed by ${agent.slug}` }),
                },
              ],
            };
          },
        }),
    });

    const llmGateway = new LlmGateway({
      agentRepo: repos.agents,
      ledgerRepo: repos.ledger,
      modelRegistry: registry,
    });
    const embeddingService = new EmbeddingService();
    const mcpHub = new McpHub({
      mcpRepo: repos.mcp,
      approvalRepo: repos.approvals,
    });

    const orchestrator = new OfficeOrchestrator({
      db,
      repos,
      llmGateway,
      embeddingService,
      mcpHub,
    });

    const broadcastEvents: WsServerEvent[] = [];
    const streamHub: StreamHubInterface = {
      registerSocket: () => {},
      broadcast: (event) => {
        broadcastEvents.push(event);
      },
      getClientCount: () => 0,
      closeAll: () => {},
    };

    let botToken: string | null = options?.initialBotToken ?? 'secret-bot-token-123';
    let telegramChatId: string | null = '998877';
    let webhookUrl: string | null = null;
    let desktopNotificationsEnabled = true;

    const webhookSpy = vi.fn(
      async (
        payload: unknown,
        secretHeader?: string,
      ): Promise<{ ok: boolean; resolvedApprovalId?: string }> => {
        if (secretHeader !== 'expected-secret') {
          return { ok: false };
        }
        const body = payload as { callback_query?: { data?: string } } | null;
        const data = body?.callback_query?.data;
        if (typeof data === 'string' && data.startsWith('approve:')) {
          return { ok: true, resolvedApprovalId: data.slice('approve:'.length) };
        }
        return { ok: true };
      },
    );

    const notifier: NotifierInterface = {
      getSettings: () => ({
        telegramBotTokenConfigured: Boolean(botToken),
        telegramChatId,
        webhookUrl,
        desktopNotificationsEnabled,
      }),
      updateSettings: (input) => {
        if (input.telegramBotToken !== undefined) {
          botToken = input.telegramBotToken;
        }
        if (input.telegramChatId !== undefined) {
          telegramChatId = input.telegramChatId;
        }
        if (input.webhookUrl !== undefined) {
          webhookUrl = input.webhookUrl;
        }
        if (input.desktopNotificationsEnabled !== undefined) {
          desktopNotificationsEnabled = input.desktopNotificationsEnabled;
        }
        return notifier.getSettings();
      },
      notifyEvent: async () => {},
      handleTelegramWebhook: webhookSpy,
    };

    const ctx: DaemonContext = {
      config: {
        host: '127.0.0.1',
        port: 0,
        dbPath: ':memory:',
        corsOrigins: ['http://127.0.0.1:3000'],
      },
      db,
      repos,
      orchestrator,
      mcpHub,
      streamHub,
      notifier,
      startedAt: Date.now() - 250,
      ...(options?.discoverCliBackends ? { discoverCliBackends: options.discoverCliBackends } : {}),
      ...(options?.discoverOllamaModels ? { discoverOllamaModels: options.discoverOllamaModels } : {}),
    };

    const app = Fastify();
    openApps.push(app);
    await registerRoutes(app, ctx);
    await app.ready();

    return { app, db, repos, orchestrator, mcpHub, ctx, broadcastEvents, webhookSpy };
  }

  afterEach(async () => {
    while (openApps.length > 0) {
      await openApps.pop()!.close().catch(() => {});
    }
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('GET /api/health returns daemon status, version, and non-negative uptimeMs', async () => {
    const { app } = await createHarness();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.version).toBe('0.1.0');
    expect(typeof body.uptimeMs).toBe('number');
    expect(body.uptimeMs).toBeGreaterThanOrEqual(200);
  });

  it('projects CRUD validates input, seeds default agents only when needed, handles 409/404', async () => {
    const { app, repos } = await createHarness();
    const repoPath1 = await createTempGitRepo();
    const repoPath2 = await createTempGitRepo();

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: '   ', rootPath: '' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toBe('ValidationError');
    expect(Array.isArray(invalid.json().issues)).toBe(true);

    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'My Project', rootPath: repoPath1 },
    });
    expect(createdRes.statusCode).toBe(201);
    const project = createdRes.json();
    expect(project.name).toBe('My Project');
    expect(project.rootPath).toBe(repoPath1);

    const seededAgents = repos.agents.listForProject(project.id);
    expect(seededAgents.map((a) => a.slug)).toEqual(
      expect.arrayContaining(['@router', '@manager', '@backend', '@frontend', '@qa']),
    );

    // If global agents already exist, creating a second project uses global agents without duplicating
    repos.agents.seedDefaultAgents(null);
    const secondRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Second Project', rootPath: repoPath2 },
    });
    expect(secondRes.statusCode).toBe(201);
    const secondProj = secondRes.json();
    expect(
      repos.agents.listForProject(secondProj.id).every((a) => a.projectId === null),
    ).toBe(true);

    // Duplicate rootPath -> 409
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Duplicate', rootPath: repoPath1 },
    });
    expect(dupRes.statusCode).toBe(409);

    // List projects
    const listRes = await app.inject({ method: 'GET', url: '/api/projects' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toHaveLength(2);

    // Patch project & missing project
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${project.id}`,
      payload: { name: 'Renamed Project', defaultCbConfig: { maxBudgetUsd: 5 } },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().name).toBe('Renamed Project');
    expect(patchRes.json().defaultCbConfig.maxBudgetUsd).toBe(5);

    const patchMissing = await app.inject({
      method: 'PATCH',
      url: '/api/projects/nonexistent',
      payload: { name: 'Nope' },
    });
    expect(patchMissing.statusCode).toBe(404);

    // Delete project
    const delRes = await app.inject({ method: 'DELETE', url: `/api/projects/${project.id}` });
    expect(delRes.statusCode).toBe(204);

    const delMissing = await app.inject({ method: 'DELETE', url: `/api/projects/${project.id}` });
    expect(delMissing.statusCode).toBe(404);
  });

  it('agents CRUD emits agent_updated WS event on create & hot-swap patch, and protects referenced agents', async () => {
    const { app, repos, broadcastEvents } = await createHarness();
    const repoPath = await createTempGitRepo();
    const project = repos.projects.create({ name: 'AgentProj', rootPath: repoPath });

    // Create global agent
    const createGlobal = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: {
        projectId: null,
        slug: '@security',
        name: 'Security Reviewer',
        roleKind: 'specialist',
        systemPrompt: 'Audit everything.',
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
      },
    });
    expect(createGlobal.statusCode).toBe(201);
    const globalAgent = createGlobal.json();
    expect(broadcastEvents).toContainEqual({
      type: 'agent_updated',
      projectId: 'global',
      agent: globalAgent,
    });

    // Create project agent
    const createProjAgent = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: {
        projectId: project.id,
        slug: '@devops',
        name: 'DevOps Engineer',
        roleKind: 'specialist',
        systemPrompt: 'Manage infra.',
        provider: 'openai',
        model: 'gpt-4o',
      },
    });
    expect(createProjAgent.statusCode).toBe(201);
    const projAgent = createProjAgent.json();
    expect(broadcastEvents).toContainEqual({
      type: 'agent_updated',
      projectId: project.id,
      agent: projAgent,
    });

    // Duplicate slug in same scope -> 409
    const dupSlug = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: {
        projectId: project.id,
        slug: '@devops',
        name: 'Dup DevOps',
        roleKind: 'specialist',
        systemPrompt: 'Dup',
        provider: 'openai',
        model: 'gpt-4o',
      },
    });
    expect(dupSlug.statusCode).toBe(409);

    // GET with projectId returns project + global
    const listProj = await app.inject({
      method: 'GET',
      url: `/api/agents?projectId=${project.id}`,
    });
    expect(listProj.statusCode).toBe(200);
    expect(listProj.json().map((a: AgentProfile) => a.slug)).toEqual(['@devops', '@security']);

    // GET without projectId returns all
    const listAll = await app.inject({ method: 'GET', url: '/api/agents' });
    expect(listAll.statusCode).toBe(200);
    expect(listAll.json()).toHaveLength(2);

    // Hot-swap PATCH
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/agents/${projAgent.id}`,
      payload: { provider: 'google', model: 'gemini-2.5-pro', temperature: 0.4 },
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = patchRes.json();
    expect(patched.provider).toBe('google');
    expect(patched.model).toBe('gemini-2.5-pro');
    expect(broadcastEvents[broadcastEvents.length - 1]).toEqual({
      type: 'agent_updated',
      projectId: project.id,
      agent: patched,
    });

    // Deleting an agent referenced by a subtask returns 409 Conflict instead of 500
    const thread = repos.threads.create({ projectId: project.id, title: 'FK check' });
    const task = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Keep agent ref',
      baseBranch: 'main',
    });
    repos.tasks.createSubtask({
      taskRunId: task.id,
      assignedAgentId: globalAgent.id,
      title: 'Sub',
      acceptanceCriteria: 'Done',
    });
    expect((await app.inject({ method: 'DELETE', url: `/api/agents/${globalAgent.id}` })).statusCode).toBe(
      409,
    );

    // 404 on missing patch/delete
    expect(
      (await app.inject({ method: 'PATCH', url: '/api/agents/missing', payload: { model: 'x' } }))
        .statusCode,
    ).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/agents/${projAgent.id}` })).statusCode).toBe(
      204,
    );
    expect((await app.inject({ method: 'DELETE', url: `/api/agents/${projAgent.id}` })).statusCode).toBe(
      404,
    );
  });

  it('GET /api/system/cli-backends discovers local CLI backends and POST/PATCH /api/agents persist cli_agent cliConfig', async () => {
    const { app: defaultApp } = await createHarness();
    const defaultRes = await defaultApp.inject({
      method: 'GET',
      url: '/api/system/cli-backends',
    });
    expect(defaultRes.statusCode).toBe(200);
    const defaultBackends = CliBackendStatusSchema.array().parse(defaultRes.json());
    expect(defaultBackends.map((item) => item.backend)).toEqual([
      'agy',
      'gemini',
      'claude',
      'codex',
      'custom',
    ]);
    expect(defaultBackends.find((item) => item.backend === 'custom')?.installed).toBe(true);

    const mockStatuses: CliBackendStatus[] = [
      {
        backend: 'agy',
        installed: true,
        executablePath: 'C:\\Tools\\agy.exe',
        supportsResume: true,
        supportsJsonOutput: true,
      },
      {
        backend: 'gemini',
        installed: true,
        executablePath: 'C:\\Tools\\gemini.cmd',
        supportsResume: true,
        supportsJsonOutput: true,
      },
      {
        backend: 'claude',
        installed: false,
        executablePath: null,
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
      {
        backend: 'custom',
        installed: true,
        executablePath: null,
        supportsResume: false,
        supportsJsonOutput: false,
      },
    ];
    const discoverCliBackends = vi.fn(async () => mockStatuses);

    const { app, repos, broadcastEvents } = await createHarness({ discoverCliBackends });
    const hookedRes = await app.inject({
      method: 'GET',
      url: '/api/system/cli-backends',
    });
    expect(hookedRes.statusCode).toBe(200);
    expect(discoverCliBackends).toHaveBeenCalledTimes(1);
    expect(CliBackendStatusSchema.array().parse(hookedRes.json())).toEqual(mockStatuses);

    const repoPath = await createTempGitRepo();
    const project = repos.projects.create({ name: 'CliAgentProj', rootPath: repoPath });

    const createCliAgent = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: {
        projectId: project.id,
        slug: '@cli-coder',
        name: 'CLI Coder',
        roleKind: 'specialist',
        systemPrompt: 'Implement features cleanly via CLI.',
        provider: 'cli_agent',
        model: 'claude-cli',
        cliConfig: {
          backend: 'claude',
          executionMode: 'hybrid',
          extraArgs: ['--allowedTools', 'Read'],
          reuseSession: true,
          subModel: 'sonnet',
          effort: 'high',
        },
      },
    });
    expect(createCliAgent.statusCode).toBe(201);
    const created = createCliAgent.json();
    expect(created.provider).toBe('cli_agent');
    expect(created.model).toBe('claude-cli');
    expect(created.cliConfig).toEqual({
      backend: 'claude',
      executionMode: 'hybrid',
      extraArgs: ['--allowedTools', 'Read'],
      reuseSession: true,
      subModel: 'sonnet',
      effort: 'high',
    });
    expect(broadcastEvents).toContainEqual({
      type: 'agent_updated',
      projectId: project.id,
      agent: created,
    });

    const patchCliAgent = await app.inject({
      method: 'PATCH',
      url: `/api/agents/${created.id}`,
      payload: {
        model: 'gemini-cli',
        cliConfig: {
          backend: 'gemini',
          executionMode: 'autonomous_subprocess',
          extraArgs: ['--approval-mode', 'yolo'],
          reuseSession: false,
          subModel: 'gemini-2.5-pro',
        },
      },
    });
    expect(patchCliAgent.statusCode).toBe(200);
    const patched = patchCliAgent.json();
    expect(patched.provider).toBe('cli_agent');
    expect(patched.model).toBe('gemini-cli');
    expect(patched.cliConfig).toEqual({
      backend: 'gemini',
      executionMode: 'autonomous_subprocess',
      extraArgs: ['--approval-mode', 'yolo'],
      reuseSession: false,
      subModel: 'gemini-2.5-pro',
    });
    expect(broadcastEvents[broadcastEvents.length - 1]).toEqual({
      type: 'agent_updated',
      projectId: project.id,
      agent: patched,
    });

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/agents?projectId=${project.id}`,
    });
    expect(listRes.statusCode).toBe(200);
    const persisted = listRes.json().find((a: AgentProfile) => a.id === created.id);
    expect(persisted?.provider).toBe('cli_agent');
    expect(persisted?.cliConfig).toEqual(patched.cliConfig);
  });

  it('MCP servers CRUD validates, syncs McpHub on create/update/delete, handles 404', async () => {
    const { app, repos, mcpHub } = await createHarness();
    const repoPath = await createTempGitRepo();
    const project = repos.projects.create({ name: 'McpProj', rootPath: repoPath });
    const registerSpy = vi.spyOn(mcpHub, 'registerServer');
    const unregisterSpy = vi.spyOn(mcpHub, 'unregisterServer');

    const bad = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { name: 'Bad', transport: 'invalid_transport', commandOrUrl: 'x' },
    });
    expect(bad.statusCode).toBe(400);

    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: {
        projectId: project.id,
        name: 'github',
        transport: 'stdio',
        commandOrUrl: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        envKeys: ['GITHUB_TOKEN'],
        toolPolicies: { list_issues: 'read_only' },
      },
    });
    expect(createdRes.statusCode).toBe(201);
    const server = createdRes.json();
    expect(registerSpy).toHaveBeenCalledWith(server);

    const createdDisabledRes = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: {
        projectId: project.id,
        name: 'disabled-srv',
        transport: 'stdio',
        commandOrUrl: 'npx',
        enabled: false,
      },
    });
    expect(createdDisabledRes.statusCode).toBe(201);
    const disabledServer = createdDisabledRes.json();
    expect(registerSpy).toHaveBeenCalledTimes(1);

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/mcp-servers?projectId=${project.id}`,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toHaveLength(2);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-servers/${server.id}`,
      payload: { enabled: false },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().enabled).toBe(false);
    expect(unregisterSpy).toHaveBeenCalledWith(server.id);

    const reEnableRes = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-servers/${disabledServer.id}`,
      payload: { enabled: true },
    });
    expect(reEnableRes.statusCode).toBe(200);
    expect(registerSpy).toHaveBeenCalledWith(reEnableRes.json());

    expect(
      (await app.inject({ method: 'PATCH', url: '/api/mcp-servers/missing', payload: { enabled: true } }))
        .statusCode,
    ).toBe(404);

    const delRes = await app.inject({ method: 'DELETE', url: `/api/mcp-servers/${server.id}` });
    expect(delRes.statusCode).toBe(204);
    expect(unregisterSpy).toHaveBeenCalledTimes(2);
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/mcp-servers/${server.id}` })).statusCode,
    ).toBe(404);
  });

  it('threads & messages endpoints handle direct replies, task-creating posts, visibility & cursor pagination', async () => {
    const { app, repos, orchestrator } = await createHarness();
    const repoPath = await createTempGitRepo();
    const project = repos.projects.create({ name: 'ChatProj', rootPath: repoPath });
    repos.agents.seedDefaultAgents(project.id);

    expect((await app.inject({ method: 'GET', url: '/api/threads' })).statusCode).toBe(400);

    const createThreadRes = await app.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { projectId: project.id, title: 'General' },
    });
    expect(createThreadRes.statusCode).toBe(201);
    const thread = createThreadRes.json();

    const listThreadsRes = await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}`,
    });
    expect(listThreadsRes.statusCode).toBe(200);
    expect(listThreadsRes.json()).toHaveLength(1);

    // Direct reply message (taskRun === null)
    const postMsgRes = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/messages`,
      payload: { content: 'Hello team!' },
    });
    expect(postMsgRes.statusCode).toBe(201);
    const postDto = PostMessageResponseSchema.parse(postMsgRes.json());
    expect(postDto.message.content).toBe('Hello team!');
    expect(postDto.taskRun).toBeNull();

    // Mentioned specialist message (creates a TaskRun!)
    const postTaskMsgRes = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/messages`,
      payload: {
        content: '/gorev Add health check docs',
        targetAgentSlug: '@backend',
        circuitBreakerMode: 'enabled',
      },
    });
    expect(postTaskMsgRes.statusCode).toBe(201);
    const taskPostDto = PostMessageResponseSchema.parse(postTaskMsgRes.json());
    expect(taskPostDto.taskRun).not.toBeNull();
    await orchestrator.waitForTask(taskPostDto.taskRun!.id);

    repos.messages.append({
      threadId: thread.id,
      senderType: 'system',
      visibility: 'internal_discussion',
      content: 'Internal note',
    });

    const mainChatOnly = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}/messages?visibility=main_chat`,
    });
    expect(mainChatOnly.statusCode).toBe(200);
    expect(mainChatOnly.json().every((m: { visibility: string }) => m.visibility === 'main_chat')).toBe(
      true,
    );

    const multiVis = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}/messages?visibility=main_chat,internal_discussion`,
    });
    expect(multiVis.statusCode).toBe(200);
    expect(multiVis.json().some((m: { visibility: string }) => m.visibility === 'internal_discussion')).toBe(
      true,
    );

    const afterFirst = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}/messages?afterMessageId=${postDto.message.id}&limit=1`,
    });
    expect(afterFirst.statusCode).toBe(200);
    expect(afterFirst.json()).toHaveLength(1);
    expect(afterFirst.json()[0].id).not.toBe(postDto.message.id);

    // Invalid visibility -> 400; missing cursor -> 404; missing thread -> 404
    expect(
      (await app.inject({ method: 'GET', url: `/api/threads/${thread.id}/messages?visibility=bogus` }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/threads/${thread.id}/messages?afterMessageId=unknown-msg`,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/threads/missing-thread/messages',
          payload: { content: 'Hi' },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('tasks, circuit breaker toggle, task diff, and approvals resolve cleanly', async () => {
    const { app, repos, orchestrator } = await createHarness();
    const repoPath = await createTempGitRepo();
    const project = repos.projects.create({ name: 'TaskProj', rootPath: repoPath });
    const agents = repos.agents.seedDefaultAgents(project.id);
    const backend = agents.find((a) => a.slug === '@backend')!;
    const thread = repos.threads.create({ projectId: project.id, title: 'Feature' });

    const taskRun = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Build feature',
      status: 'CIRCUIT_BROKEN',
      baseBranch: 'main',
      spentUsd: 2.5,
      cbConfig: {
        mode: 'enabled',
        maxBudgetUsd: 2.0,
        maxTurns: 40,
        maxDiscussionRounds: 6,
        maxIdenticalFailures: 3,
      },
    });
    const subtask = repos.tasks.createSubtask({
      taskRunId: taskRun.id,
      assignedAgentId: backend.id,
      title: 'Implement module',
      acceptanceCriteria: 'Done',
      status: 'COMPLETED',
    });

    expect((await app.inject({ method: 'GET', url: '/api/tasks' })).statusCode).toBe(400);

    const listTasksRes = await app.inject({
      method: 'GET',
      url: `/api/tasks?projectId=${project.id}`,
    });
    expect(listTasksRes.statusCode).toBe(200);
    expect(listTasksRes.json()).toHaveLength(1);

    const getTaskRes = await app.inject({ method: 'GET', url: `/api/tasks/${taskRun.id}` });
    expect(getTaskRes.statusCode).toBe(200);
    expect(getTaskRes.json().taskRun.id).toBe(taskRun.id);
    expect(getTaskRes.json().subtasks).toHaveLength(1);
    expect(getTaskRes.json().subtasks[0].id).toBe(subtask.id);

    expect((await app.inject({ method: 'GET', url: '/api/tasks/missing' })).statusCode).toBe(404);

    // Invalid CB payload -> 400
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/tasks/${taskRun.id}/circuit-breaker`,
          payload: { maxTurns: -1 },
        })
      ).statusCode,
    ).toBe(400);

    // Circuit breaker toggle: disabling CB on CIRCUIT_BROKEN task resumes & completes
    const cbRes = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskRun.id}/circuit-breaker`,
      payload: { mode: 'disabled' },
    });
    expect(cbRes.statusCode).toBe(200);
    expect(cbRes.json().cbConfig.mode).toBe('disabled');
    await orchestrator.waitForTask(taskRun.id);

    // Task diff
    const diffRes = await app.inject({ method: 'GET', url: `/api/tasks/${taskRun.id}/diff` });
    expect(diffRes.statusCode).toBe(200);
    const diffDto = TaskDiffResponseSchema.parse(diffRes.json());
    expect(diffDto.taskRunId).toBe(taskRun.id);
    expect(diffDto.baseBranch).toBe('main');

    expect((await app.inject({ method: 'GET', url: '/api/tasks/missing/diff' })).statusCode).toBe(404);

    // Approval queue & resolution
    repos.tasks.updateTaskStatus(taskRun.id, 'APPROVAL_REQUIRED');
    const approval = repos.approvals.create({
      taskRunId: taskRun.id,
      subtaskId: subtask.id,
      agentId: backend.id,
      actionKind: 'deploy',
      payload: { reason: 'Deploy release' },
      status: 'PENDING',
    });

    const listApprovalsRes = await app.inject({
      method: 'GET',
      url: `/api/approvals?projectId=${project.id}&status=PENDING`,
    });
    expect(listApprovalsRes.statusCode).toBe(200);
    expect(listApprovalsRes.json()).toHaveLength(1);
    expect(listApprovalsRes.json()[0].id).toBe(approval.id);

    // Invalid resolve payload -> 400
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/approvals/${approval.id}/resolve`,
          payload: {},
        })
      ).statusCode,
    ).toBe(400);

    const resolveRes = await app.inject({
      method: 'POST',
      url: `/api/approvals/${approval.id}/resolve`,
      payload: { approved: true, reviewerNote: 'LGTM' },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json().status).toBe('APPROVED');
    expect(resolveRes.json().reviewerNote).toBe('LGTM');

    // Filter by status=APPROVED
    const approvedList = await app.inject({
      method: 'GET',
      url: `/api/approvals?projectId=${project.id}&status=APPROVED`,
    });
    expect(approvedList.statusCode).toBe(200);
    expect(approvedList.json()).toHaveLength(1);

    // Resolving already resolved approval -> 409
    const resolveAgain = await app.inject({
      method: 'POST',
      url: `/api/approvals/${approval.id}/resolve`,
      payload: { approved: false },
    });
    expect(resolveAgain.statusCode).toBe(409);

    // Unknown approval -> 404
    const resolveMissing = await app.inject({
      method: 'POST',
      url: '/api/approvals/missing/resolve',
      payload: { approved: true },
    });
    expect(resolveMissing.statusCode).toBe(404);
  });

  it('metrics, redacted notification settings, and telegram webhook work cleanly', async () => {
    const { app, repos, webhookSpy } = await createHarness({ initialBotToken: 'tg-secret-999' });
    const repoPath = await createTempGitRepo();
    const project = repos.projects.create({ name: 'MetricsProj', rootPath: repoPath });
    const agents = repos.agents.seedDefaultAgents(project.id);
    const backend = agents.find((a) => a.slug === '@backend')!;
    const thread = repos.threads.create({ projectId: project.id, title: 'Metrics' });
    const taskRun = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Count tokens',
      baseBranch: 'main',
    });

    repos.ledger.record({
      projectId: project.id,
      taskRunId: taskRun.id,
      agentId: backend.id,
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      inputTokens: 1000,
      cachedInputTokens: 400,
      outputTokens: 200,
      costUsd: 0.012,
      latencyMs: 500,
    });

    expect((await app.inject({ method: 'GET', url: '/api/metrics/tokens' })).statusCode).toBe(400);

    const projectMetricsRes = await app.inject({
      method: 'GET',
      url: `/api/metrics/tokens?projectId=${project.id}`,
    });
    expect(projectMetricsRes.statusCode).toBe(200);
    const projMetrics = TokenMetricsSummarySchema.parse(projectMetricsRes.json());
    expect(projMetrics.totalInputTokens).toBe(1000);
    expect(projMetrics.totalCachedInputTokens).toBe(400);
    expect(projMetrics.cacheHitRatio).toBeCloseTo(0.4);
    expect(projMetrics.byAgent[0]?.agentSlug).toBe('@backend');
    expect(projMetrics.byAgent[0]?.agentName).toBe('Backend Engineer');

    const taskMetricsRes = await app.inject({
      method: 'GET',
      url: `/api/metrics/tokens?taskRunId=${taskRun.id}`,
    });
    expect(taskMetricsRes.statusCode).toBe(200);
    expect(taskMetricsRes.json().taskRunId).toBe(taskRun.id);

    expect(
      (await app.inject({ method: 'GET', url: '/api/metrics/tokens?taskRunId=missing-task' }))
        .statusCode,
    ).toBe(404);

    // Notification settings (redacted!)
    const getNotif = await app.inject({ method: 'GET', url: '/api/settings/notifications' });
    expect(getNotif.statusCode).toBe(200);
    expect(getNotif.body).not.toContain('tg-secret-999');
    const parsedNotif = NotificationSettingsSchema.parse(getNotif.json());
    expect(parsedNotif.telegramBotTokenConfigured).toBe(true);
    expect((getNotif.json() as Record<string, unknown>).telegramBotToken).toBeUndefined();

    const badPatchNotif = await app.inject({
      method: 'PATCH',
      url: '/api/settings/notifications',
      payload: { webhookUrl: 'not-a-valid-url' },
    });
    expect(badPatchNotif.statusCode).toBe(400);

    const patchNotif = await app.inject({
      method: 'PATCH',
      url: '/api/settings/notifications',
      payload: {
        telegramBotToken: 'new-secret-token-abc',
        webhookUrl: 'https://example.com/hook',
        desktopNotificationsEnabled: false,
      },
    });
    expect(patchNotif.statusCode).toBe(200);
    expect(patchNotif.body).not.toContain('new-secret-token-abc');
    expect(patchNotif.json()).toEqual({
      telegramBotTokenConfigured: true,
      telegramChatId: '998877',
      webhookUrl: 'https://example.com/hook',
      desktopNotificationsEnabled: false,
    });

    // Telegram webhook forwarding (401 on failed auth, 200 on success)
    const badTgWebhook = await app.inject({
      method: 'POST',
      url: '/api/webhooks/telegram',
      headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
      payload: { callback_query: { data: 'approve:appr-123' } },
    });
    expect(badTgWebhook.statusCode).toBe(401);
    expect(badTgWebhook.json()).toEqual({ ok: false });

    const tgWebhook = await app.inject({
      method: 'POST',
      url: '/api/webhooks/telegram',
      headers: { 'x-telegram-bot-api-secret-token': 'expected-secret' },
      payload: { callback_query: { data: 'approve:appr-123' } },
    });
    expect(tgWebhook.statusCode).toBe(200);
    expect(tgWebhook.json()).toEqual({ ok: true, resolvedApprovalId: 'appr-123' });
    expect(webhookSpy).toHaveBeenLastCalledWith(
      { callback_query: { data: 'approve:appr-123' } },
      'expected-secret',
    );
  });

  it('rejects explicit JSON null body with 400 and redacts Error and non-Error secrets in 500 error logs and responses', async () => {
    const { app } = await createHarness();

    const nullBodyRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { 'content-type': 'application/json' },
      payload: 'null',
    });
    expect(nullBodyRes.statusCode).toBe(400);
    expect(nullBodyRes.json()).toEqual({
      error: 'BadRequest',
      message: 'Request body must be a JSON object',
    });

    // Trigger an unexpected 500 from a route handler by registering a route before testing or testing via custom Fastify instance
    const isolatedApp = Fastify();
    openApps.push(isolatedApp);
    const { installRouteErrorHandler } = await import('../src/routes/http-helpers.js');
    installRouteErrorHandler(isolatedApp);
    const loggedErrors: unknown[] = [];
    isolatedApp.addHook('onRequest', async (request) => {
      vi.spyOn(request.log, 'error').mockImplementation((...args: unknown[]) => {
        loggedErrors.push(args[0]);
      });
    });
    isolatedApp.get('/boom', async () => {
      throw new Error(
        'Upstream call failed with OPENAI_API_KEY="sk-proj-abcdefghijklmnopqrstuvwxyz123456"',
      );
    });
    isolatedApp.get('/boom-string', async () => {
      throw 'Bearer supersecrettokenvalue123456';
    });
    isolatedApp.get('/boom-obj', async () => {
      throw { token: 'sk-ant-abcdefghijklmnopqrstuvwxyz123456' };
    });
    await isolatedApp.ready();

    const boomRes = await isolatedApp.inject({ method: 'GET', url: '/boom' });
    expect(boomRes.statusCode).toBe(500);
    expect(boomRes.body).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    expect(boomRes.json().message).toContain('[REDACTED]');

    const boomStrRes = await isolatedApp.inject({ method: 'GET', url: '/boom-string' });
    expect(boomStrRes.statusCode).toBe(500);
    expect(boomStrRes.body).not.toContain('supersecrettokenvalue123456');

    const boomObjRes = await isolatedApp.inject({ method: 'GET', url: '/boom-obj' });
    expect(boomObjRes.statusCode).toBe(500);
    expect(boomObjRes.body).not.toContain('sk-ant-abcdefghijklmnopqrstuvwxyz123456');

    const serializedLogs = JSON.stringify(loggedErrors);
    expect(serializedLogs).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    expect(serializedLogs).not.toContain('supersecrettokenvalue123456');
    expect(serializedLogs).not.toContain('sk-ant-abcdefghijklmnopqrstuvwxyz123456');
    expect(serializedLogs).toContain('[REDACTED]');
  });

  it('GET /api/system/ollama-models returns discovered models and POST /api/threads/:id/messages forwards localOnly', async () => {
    const mockOllamaResult: OllamaDiscoveryResult = {
      available: true,
      baseUrl: 'http://127.0.0.1:11434',
      models: [
        {
          name: 'qwen2.5-coder:7b',
          size: 4683075271,
          parameterSize: '7.6B',
          quantizationLevel: 'Q4_K_M',
        },
      ],
    };
    const discoverOllamaModelsSpy = vi.fn(async () => mockOllamaResult);

    const { app, repos } = await createHarness({
      discoverOllamaModels: discoverOllamaModelsSpy,
      onModelCall: async (agent) => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 8 },
        text: `Local reply from ${agent.slug}`,
      }),
    });

    const ollamaRes = await app.inject({
      method: 'GET',
      url: '/api/system/ollama-models',
    });
    expect(ollamaRes.statusCode).toBe(200);
    expect(discoverOllamaModelsSpy).toHaveBeenCalledTimes(1);
    expect(OllamaDiscoveryResultSchema.parse(ollamaRes.json())).toEqual(mockOllamaResult);

    const repoPath = await createTempGitRepo();
    const project = repos.projects.create({ name: 'LocalRouteProj', rootPath: repoPath });
    const thread = repos.threads.create({ projectId: project.id, title: 'Local' });
    repos.agents.create({
      projectId: project.id,
      slug: '@cloud-only',
      name: 'Cloud Agent',
      roleKind: 'specialist',
      systemPrompt: 'Cloud only',
      provider: 'openai',
      model: 'gpt-4o',
    });

    // Rejects when no local agent exists and localOnly: true
    const noLocalRes = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/messages`,
      payload: { content: 'Selam', localOnly: true },
    });
    expect(noLocalRes.statusCode).toBe(500);
    expect(noLocalRes.json().message).toContain('Basit Mod');

    // Add local Ollama agent and post with localOnly: true
    const localOllama = repos.agents.create({
      projectId: project.id,
      slug: '@local-ollama',
      name: 'Local Ollama',
      roleKind: 'specialist',
      systemPrompt: 'Local Ollama agent',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
    });

    const okRes = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/messages`,
      payload: { content: 'Yerel merhaba', localOnly: true },
    });
    expect(okRes.statusCode).toBe(201);
    const dto = PostMessageResponseSchema.parse(okRes.json());
    expect(dto.taskRun).toBeNull();

    const msgs = repos.messages.listByThread(thread.id, { visibility: 'main_chat' });
    expect(msgs.some((m) => m.senderAgentId === localOllama.id && m.content === 'Local reply from @local-ollama')).toBe(true);
  });
});
