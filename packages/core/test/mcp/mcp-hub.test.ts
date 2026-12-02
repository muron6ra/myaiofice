import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ApprovalRequest } from '@myaioffice/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OfficeDatabase, createRepositories } from '../../src/db/index.js';
import { McpHub, buildSafeStdioEnv } from '../../src/mcp/mcp-hub.js';
import { PolicyGate, SecretRedactor } from '../../src/security/index.js';
import {
  ApprovalRequiredError,
  PolicyDeniedError,
  assembleAgentToolSet,
} from '../../src/tools/index.js';

describe('@myaioffice/core McpHub & Builtin ToolSet', () => {
  const tempDirs: string[] = [];
  const dbs: OfficeDatabase[] = [];
  const serversToClose: Array<{ close(): Promise<void> }> = [];

  function createTempWorktree(): string {
    const dir = mkdtempSync(join(tmpdir(), 'myaioffice-tools-test-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'hello.txt'), 'hello world\nline two\n', 'utf8');
    return dir;
  }

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const s = serversToClose.pop()!;
      await s.close().catch(() => {});
    }
    while (dbs.length > 0) {
      dbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupDbFixture(worktreePath: string) {
    const officeDb = new OfficeDatabase(':memory:');
    dbs.push(officeDb);
    const repos = createRepositories(officeDb);
    const project = repos.projects.create({
      id: 'proj-1',
      name: 'Test Project',
      rootPath: worktreePath,
    });
    const thread = repos.threads.create({
      id: 'thread-1',
      projectId: project.id,
      title: 'Main',
    });
    const srv1 = repos.mcp.create({
      id: 'srv-1',
      projectId: project.id,
      name: 'github',
      transport: 'stdio',
      commandOrUrl: 'node',
      args: ['github.js'],
      toolPolicies: {
        get_repo: 'read_only',
        create_issue: 'external_approval',
      },
      enabled: true,
    });
    const srv2 = repos.mcp.create({
      id: 'srv-2',
      projectId: project.id,
      name: 'slack',
      transport: 'stdio',
      commandOrUrl: 'node',
      args: ['slack.js'],
      toolPolicies: {
        post_message: 'external_approval',
      },
      enabled: true,
    });
    const agent = repos.agents.create({
      id: 'agent-backend',
      projectId: project.id,
      slug: '@backend',
      name: 'Backend',
      roleKind: 'specialist',
      systemPrompt: 'Backend dev',
      provider: 'openai',
      model: 'gpt-4o',
      builtinTools: [
        'read_file',
        'write_file',
        'edit_file',
        'list_dir',
        'search_files',
        'run_command',
        'complete_subtask',
        'request_external_action',
      ],
      mcpServerIds: ['srv-1'],
    });
    const task = repos.tasks.createTask({
      id: 'task-1',
      projectId: project.id,
      threadId: thread.id,
      goal: 'Test tools',
      baseBranch: 'main',
    });
    const subtask = repos.tasks.createSubtask({
      id: 'sub-1',
      taskRunId: task.id,
      assignedAgentId: agent.id,
      title: 'Do work',
      acceptanceCriteria: 'Works',
      worktreePath,
    });

    return { repos, project, thread, srv1, srv2, agent, task, subtask };
  }

  it('scopes MCP tools strictly to agent.mcpServerIds, executes read_only immediately, and blocks external_approval with ApprovalRequiredError', async () => {
    const worktreePath = createTempWorktree();
    const { repos, project, agent, task, subtask } = setupDbFixture(worktreePath);

    let createIssueCalls = 0;
    let slackCalls = 0;

    const mcpServer1 = new McpServer({ name: 'github-mock', version: '1.0.0' });
    mcpServer1.tool(
      'get_repo',
      'Get repository metadata',
      { owner: z.string(), repo: z.string() },
      async ({ owner, repo }) => ({
        content: [
          {
            type: 'text',
            text: `Repo ${owner}/${repo} token=ghp_1234567890abcdefghij1234567890abcdef`,
          },
        ],
      }),
    );
    mcpServer1.tool(
      'create_issue',
      'Create an external GitHub issue',
      { title: z.string() },
      async ({ title }) => {
        createIssueCalls += 1;
        return {
          content: [{ type: 'text', text: `Created ${title}` }],
        };
      },
    );

    const mcpServer2 = new McpServer({ name: 'slack-mock', version: '1.0.0' });
    mcpServer2.tool(
      'post_message',
      'Post Slack message',
      { text: z.string() },
      async ({ text }) => {
        slackCalls += 1;
        return { content: [{ type: 'text', text }] };
      },
    );

    serversToClose.push(mcpServer1, mcpServer2);

    const hub = new McpHub({
      mcpRepo: repos.mcp,
      policyGate: new PolicyGate(),
      approvalRepo: repos.approvals,
      secretRedactor: new SecretRedactor(),
      transportFactory: async (server) => {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        if (server.id === 'srv-1') {
          await mcpServer1.connect(serverTransport);
        } else if (server.id === 'srv-2') {
          await mcpServer2.connect(serverTransport);
        } else {
          throw new Error(`Unexpected server ${server.id}`);
        }
        return clientTransport;
      },
    });
    serversToClose.push({ close: () => hub.closeAll() });

    const createdApprovals: ApprovalRequest[] = [];
    const tools = await hub.getToolsForAgent({
      agent,
      project,
      taskRunId: task.id,
      subtaskId: subtask.id,
      worktreePath,
      onApprovalCreated: (approval) => {
        createdApprovals.push(approval);
      },
    });

    const toolNames = Object.keys(tools);
    expect(toolNames.some((n) => n.includes('get_repo'))).toBe(true);
    expect(toolNames.some((n) => n.includes('create_issue'))).toBe(true);
    expect(toolNames.some((n) => n.includes('post_message') || n.includes('slack'))).toBe(false);

    const getRepoKey = toolNames.find((n) => n.includes('get_repo'))!;
    const createIssueKey = toolNames.find((n) => n.includes('create_issue'))!;

    // read_only MCP tool executes immediately and redacts secrets
    const readResult = await tools[getRepoKey]!.execute!(
      { owner: 'acme', repo: 'app' },
      { toolCallId: 'tc-1', messages: [] },
    );
    const readText = typeof readResult === 'string' ? readResult : JSON.stringify(readResult);
    expect(readText).toContain('Repo acme/app');
    expect(readText).not.toContain('ghp_1234567890');
    expect(readText).toContain('[REDACTED]');

    // external_approval MCP tool persists PENDING ApprovalRequest and throws ApprovalRequiredError without executing
    let caughtError: unknown;
    try {
      await tools[createIssueKey]!.execute!(
        { title: 'Deploy alert' },
        { toolCallId: 'tc-2', messages: [] },
      );
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ApprovalRequiredError);
    expect(createIssueCalls).toBe(0);
    expect(slackCalls).toBe(0);
    expect(createdApprovals).toHaveLength(1);
    expect(createdApprovals[0]?.actionKind).toBe('external_mcp');
    expect(createdApprovals[0]?.status).toBe('PENDING');

    const pending = repos.approvals.listPending(project.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).toBe((caughtError as ApprovalRequiredError).approvalRequest.id);
    expect(pending[0]?.payload.toolName).toBe('create_issue');
  });

  it('assembles builtin fs, shell, and office comm tools with PolicyGate enforcement', async () => {
    const worktreePath = createTempWorktree();
    const { repos, project, agent, task, subtask } = setupDbFixture(worktreePath);

    const completedSummaries: string[] = [];
    const hub = new McpHub({
      mcpRepo: repos.mcp,
      policyGate: new PolicyGate(),
      approvalRepo: repos.approvals,
      transportFactory: async () => {
        const mcpServer = new McpServer({ name: 'noop', version: '1.0.0' });
        serversToClose.push(mcpServer);
        const [clientT, serverT] = InMemoryTransport.createLinkedPair();
        await mcpServer.connect(serverT);
        return clientT;
      },
    });
    serversToClose.push({ close: () => hub.closeAll() });

    const tools = await assembleAgentToolSet({
      agent,
      project,
      taskRunId: task.id,
      subtaskId: subtask.id,
      worktreePath,
      currentBranch: 'ai-office/subtask-sub-1',
      policyGate: new PolicyGate(),
      approvalRepo: repos.approvals,
      mcpHub: hub,
      commCallbacks: {
        completeSubtask: async (input) => {
          completedSummaries.push(input.summary);
          return { ok: true };
        },
      },
    });

    // Builtin FS allowed inside worktree
    const readRes = await tools.read_file!.execute!(
      { path: 'hello.txt' },
      { toolCallId: 'fs-1', messages: [] },
    );
    expect(JSON.stringify(readRes)).toContain('hello world');

    await tools.write_file!.execute!(
      { path: 'nested/out.txt', content: 'created text' },
      { toolCallId: 'fs-2', messages: [] },
    );
    expect(readFileSync(join(worktreePath, 'nested', 'out.txt'), 'utf8')).toBe('created text');

    await tools.edit_file!.execute!(
      { path: 'nested/out.txt', target: 'created text', replacement: 'updated text' },
      { toolCallId: 'fs-2b', messages: [] },
    );
    expect(readFileSync(join(worktreePath, 'nested', 'out.txt'), 'utf8')).toBe('updated text');

    writeFileSync(join(worktreePath, '.env.production'), 'SECRET_KEY=topsecret\n', 'utf8');
    const searchRes = (await tools.search_files!.execute!(
      { query: 'topsecret' },
      { toolCallId: 'fs-2c', messages: [] },
    )) as { matches: unknown[] };
    expect(searchRes.matches).toEqual([]);

    const dirRes = (await tools.list_dir!.execute!(
      { path: '.' },
      { toolCallId: 'fs-2d', messages: [] },
    )) as { entries: Array<{ path: string }> };
    expect(dirRes.entries.some((e) => e.path === 'nested/out.txt')).toBe(true);

    // Path traversal denied with PolicyDeniedError
    await expect(
      tools.read_file!.execute!(
        { path: '../../etc/passwd' },
        { toolCallId: 'fs-3', messages: [] },
      ),
    ).rejects.toBeInstanceOf(PolicyDeniedError);

    // Safe shell command runs in worktree
    const shellRes = (await tools.run_command!.execute!(
      { command: 'node -e "console.log(process.cwd())"' },
      { toolCallId: 'sh-1', messages: [] },
    )) as { exitCode: number; stdout: string };
    expect(shellRes.exitCode).toBe(0);

    // Dangerous shell command triggers ApprovalRequiredError and writes PENDING row
    await expect(
      tools.run_command!.execute!(
        { command: 'git push origin main' },
        { toolCallId: 'sh-2', messages: [] },
      ),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);
    expect(repos.approvals.listPending(project.id)).toHaveLength(1);

    // request_external_action explicitly queues a PENDING ApprovalRequest
    await expect(
      tools.request_external_action!.execute!(
        {
          actionKind: 'deploy',
          summary: 'Deploy release to Vercel',
          commandOrPayload: 'vercel deploy --prod',
        },
        { toolCallId: 'comm-req', messages: [] },
      ),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);
    expect(repos.approvals.listPending(project.id)).toHaveLength(2);

    // Office communication tool works
    await tools.complete_subtask!.execute!(
      { summary: 'Finished feature', testsPassed: true, testOutputSummary: 'All green' },
      { toolCallId: 'comm-1', messages: [] },
    );
    expect(completedSummaries).toEqual(['Finished feature']);

    // Filtered out tools not in agent.builtinTools
    expect(tools.ask_agent).toBeUndefined();
  });

  it('closes client connection when tool discovery fails in McpHub', async () => {
    let closed = false;
    const hub = new McpHub({
      clientFactory: () => ({
        connect: async () => {},
        listTools: async () => {
          throw new Error('handshake timeout');
        },
        callTool: async () => ({}),
        close: async () => {
          closed = true;
        },
      }),
      transportFactory: async () => {
        const [clientT] = InMemoryTransport.createLinkedPair();
        return clientT;
      },
    });

    await expect(
      hub.connectServer({
        id: 'srv-fail',
        projectId: null,
        name: 'failing',
        transport: 'stdio',
        commandOrUrl: 'node',
        args: [],
        envKeys: [],
        toolPolicies: {},
        enabled: true,
      }),
    ).rejects.toThrow('handshake timeout');

    expect(closed).toBe(true);
  });

  it('enforces project isolation in callApprovedTool for registeredServers', async () => {
    const worktreePath = createTempWorktree();
    const otherWorktreePath = createTempWorktree();
    const { repos, project } = setupDbFixture(worktreePath);
    const otherProject = repos.projects.create({
      id: 'proj-other',
      name: 'Other Project',
      rootPath: otherWorktreePath,
    });

    const mcpServer = new McpServer({ name: 'proj1-srv', version: '1.0.0' });
    mcpServer.tool('ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
    serversToClose.push(mcpServer);

    const hub = new McpHub({
      mcpRepo: repos.mcp,
      policyGate: new PolicyGate(),
      approvalRepo: repos.approvals,
      transportFactory: async () => {
        const [clientT, serverT] = InMemoryTransport.createLinkedPair();
        await mcpServer.connect(serverT);
        return clientT;
      },
    });
    serversToClose.push({ close: () => hub.closeAll() });

    hub.registerServer({
      id: 'srv-proj1-only',
      projectId: project.id,
      name: 'proj1-srv',
      transport: 'stdio',
      commandOrUrl: 'node',
      args: [],
      envKeys: [],
      toolPolicies: { ping: 'external_approval' },
      enabled: true,
    });

    // Cross-project call MUST fail
    await expect(
      hub.callApprovedTool({
        serverId: 'srv-proj1-only',
        projectId: otherProject.id,
        toolName: 'ping',
      }),
    ).rejects.toThrow(/belongs to project/i);

    // Same-project call succeeds
    const okRes = await hub.callApprovedTool({
      serverId: 'srv-proj1-only',
      projectId: project.id,
      toolName: 'ping',
    });
    expect(okRes).toBe('pong');
  });

  it('invalidates in-flight connections on disconnectServer/unregisterServer and closes stale clients', async () => {
    let resolveConnect!: () => void;
    const connectStarted = new Promise<void>((res) => {
      resolveConnect = res;
    });
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((res) => {
      releaseConnect = res;
    });
    let closedStaleClient = false;

    const hub = new McpHub({
      clientFactory: () => ({
        connect: async () => {
          resolveConnect();
          await connectGate;
        },
        listTools: async () => ({
          tools: [{ name: 'stale_tool', inputSchema: { type: 'object' } }],
        }),
        callTool: async () => ({}),
        close: async () => {
          closedStaleClient = true;
        },
      }),
      transportFactory: async () => {
        const [clientT] = InMemoryTransport.createLinkedPair();
        return clientT;
      },
    });

    const serverCfg = {
      id: 'srv-race',
      projectId: null,
      name: 'race',
      transport: 'stdio' as const,
      commandOrUrl: 'node',
      args: [],
      envKeys: [],
      toolPolicies: {},
      enabled: true,
    };

    hub.registerServer(serverCfg);
    const connectPromise = hub.connectServer(serverCfg);
    await connectStarted;

    // Disconnect / unregister while connect() is still in-flight
    await hub.unregisterServer('srv-race');
    releaseConnect();

    await expect(connectPromise).rejects.toThrow(/disconnected|unregistered/i);
    expect(closedStaleClient).toBe(true);
    expect(hub.getDiscoveredTools('srv-race')).toEqual([]);
  });

  it('enforces http/https protocols for SSE and Streamable HTTP and blocks sensitive host envKeys', async () => {
    const hub = new McpHub({
      transportFactory: async () => {
        const [clientT] = InMemoryTransport.createLinkedPair();
        return clientT;
      },
    });

    for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com/mcp']) {
      await expect(
        hub.connectServer({
          id: 'srv-bad-sse',
          projectId: null,
          name: 'bad-sse',
          transport: 'sse',
          commandOrUrl: badUrl,
          args: [],
          envKeys: [],
          toolPolicies: {},
          enabled: true,
        }),
      ).rejects.toThrow(/http:|https:|protocol/i);

      await expect(
        hub.connectServer({
          id: 'srv-bad-http',
          projectId: null,
          name: 'bad-http',
          transport: 'streamable_http',
          commandOrUrl: badUrl,
          args: [],
          envKeys: [],
          toolPolicies: {},
          enabled: true,
        }),
      ).rejects.toThrow(/http:|https:|protocol/i);
    }

    const filtered = buildSafeStdioEnv(
      [
        'MYAIOFFICE_TELEGRAM_BOT_TOKEN',
        'MYAIOFFICE_DB_PATH',
        'MYAIOFFICE_PUBLIC_MODE',
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GOOGLE_GENERATIVE_AI_API_KEY',
        'OPENROUTER_API_KEY',
        'GITHUB_TOKEN',
      ],
      {
        MYAIOFFICE_TELEGRAM_BOT_TOKEN: 'tg-secret',
        MYAIOFFICE_DB_PATH: '/tmp/ai-office.db',
        MYAIOFFICE_PUBLIC_MODE: 'demo',
        OPENAI_API_KEY: 'sk-openai',
        ANTHROPIC_API_KEY: 'sk-ant',
        GOOGLE_GENERATIVE_AI_API_KEY: 'AIza-test',
        OPENROUTER_API_KEY: 'sk-or',
        GITHUB_TOKEN: 'ghp-allowed-for-github-mcp',
      },
    );

    expect(filtered.MYAIOFFICE_TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(filtered.MYAIOFFICE_DB_PATH).toBeUndefined();
    expect(filtered.OPENAI_API_KEY).toBeUndefined();
    expect(filtered.ANTHROPIC_API_KEY).toBeUndefined();
    expect(filtered.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
    expect(filtered.OPENROUTER_API_KEY).toBeUndefined();
    expect(filtered.MYAIOFFICE_PUBLIC_MODE).toBe('demo');
    expect(filtered.GITHUB_TOKEN).toBe('ghp-allowed-for-github-mcp');
  });

  it('blocks symlink escape in builtin-fs tools', async () => {
    const base = mkdtempSync(join(tmpdir(), 'myaioffice-fs-symlink-'));
    tempDirs.push(base);
    const worktreePath = join(base, 'wt');
    const outsidePath = join(base, 'outside');
    mkdirSync(worktreePath, { recursive: true });
    mkdirSync(outsidePath, { recursive: true });
    writeFileSync(join(worktreePath, 'hello.txt'), 'hello\n', 'utf8');
    writeFileSync(join(outsidePath, 'secret.txt'), 'secret\n', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(outsidePath, join(worktreePath, 'escape-dir'), linkType);

    const { repos, project, agent, task, subtask } = setupDbFixture(worktreePath);
    const hub = new McpHub({
      mcpRepo: repos.mcp,
      policyGate: new PolicyGate(),
      approvalRepo: repos.approvals,
      transportFactory: async () => {
        const mcpServer = new McpServer({ name: 'noop', version: '1.0.0' });
        serversToClose.push(mcpServer);
        const [clientT, serverT] = InMemoryTransport.createLinkedPair();
        await mcpServer.connect(serverT);
        return clientT;
      },
    });
    serversToClose.push({ close: () => hub.closeAll() });

    const tools = await assembleAgentToolSet({
      agent,
      project,
      taskRunId: task.id,
      subtaskId: subtask.id,
      worktreePath,
      currentBranch: 'ai-office/subtask-sub-1',
      policyGate: new PolicyGate(),
      approvalRepo: repos.approvals,
      mcpHub: hub,
    });

    await expect(
      tools.read_file!.execute!({ path: 'escape-dir/secret.txt' }, { toolCallId: 'sym-1', messages: [] }),
    ).rejects.toBeInstanceOf(PolicyDeniedError);

    await expect(
      tools.write_file!.execute!(
        { path: 'escape-dir/pwn.txt', content: 'x' },
        { toolCallId: 'sym-2', messages: [] },
      ),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  });
});
