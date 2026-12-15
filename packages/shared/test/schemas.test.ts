import { describe, expect, it } from 'vitest';
import {
  AgentProfileSchema,
  ApprovalRequestSchema,
  CircuitBreakerConfigSchema,
  CLI_AGENT_BACKENDS,
  CLI_EFFORT_LEVELS,
  CLI_EXECUTION_MODES,
  CliAgentConfigSchema,
  CliBackendStatusSchema,
  CreateAgentInputSchema,
  CreateMcpServerInputSchema,
  CreateProjectInputSchema,
  CreateThreadInputSchema,
  isLocalProvider,
  LLM_PROVIDERS,
  LOCAL_LLM_PROVIDERS,
  LocalLlmProviderSchema,
  MemoryChunkSchema,
  McpServerConfigSchema,
  MessageRecordSchema,
  NotificationSettingsSchema,
  OllamaDiscoveryResultSchema,
  PolicyDecisionSchema,
  PostMessageInputSchema,
  ProjectConfigSchema,
  ResolveApprovalInputSchema,
  SubtaskNodeSchema,
  TaskDiffResponseSchema,
  TaskRunSchema,
  ThreadRecordSchema,
  TokenLedgerEntrySchema,
  TokenMetricsSummarySchema,
  UpdateAgentInputSchema,
  UpdateMcpServerInputSchema,
  UpdateNotificationSettingsInputSchema,
  UpdateProjectInputSchema,
  UpdateTaskCircuitBreakerInputSchema,
  WsClientCommandSchema,
  WsServerEventSchema,
} from '../src/index.js';

describe('CircuitBreakerConfigSchema', () => {
  it('applies documented defaults when parsed from empty object', () => {
    const parsed = CircuitBreakerConfigSchema.parse({});
    expect(parsed).toEqual({
      mode: 'enabled',
      maxBudgetUsd: 2.0,
      maxTurns: 40,
      maxDiscussionRounds: 6,
      maxIdenticalFailures: 3,
    });
  });

  it('allows toggling mode to disabled with custom limits', () => {
    const parsed = CircuitBreakerConfigSchema.parse({
      mode: 'disabled',
      maxBudgetUsd: 12.5,
      maxTurns: 120,
      maxDiscussionRounds: 0,
      maxIdenticalFailures: 5,
    });
    expect(parsed).toEqual({
      mode: 'disabled',
      maxBudgetUsd: 12.5,
      maxTurns: 120,
      maxDiscussionRounds: 0,
      maxIdenticalFailures: 5,
    });
  });

  it.each([
    { label: 'invalid mode', input: { mode: 'paused' } },
    { label: 'zero maxBudgetUsd', input: { maxBudgetUsd: 0 } },
    { label: 'negative maxBudgetUsd', input: { maxBudgetUsd: -1.5 } },
    { label: 'fractional maxTurns', input: { maxTurns: 10.5 } },
    { label: 'zero maxTurns', input: { maxTurns: 0 } },
    { label: 'negative maxDiscussionRounds', input: { maxDiscussionRounds: -1 } },
    { label: 'zero maxIdenticalFailures', input: { maxIdenticalFailures: 0 } },
  ])('rejects $label', ({ input }) => {
    expect(() => CircuitBreakerConfigSchema.parse(input)).toThrow();
  });
});

describe('Domain entity schemas', () => {
  it('parses ProjectConfig with default protected branches, digest, and circuit breaker', () => {
    const parsed = ProjectConfigSchema.parse({
      id: 'proj_1',
      name: 'MyApp',
      rootPath: 'C:/repos/myapp',
      createdAt: 1700000000000,
    });
    expect(parsed).toEqual({
      id: 'proj_1',
      name: 'MyApp',
      rootPath: 'C:/repos/myapp',
      protectedBranches: ['main', 'master', 'develop'],
      projectDigest: '',
      digestCommitSha: null,
      defaultCbConfig: {
        mode: 'enabled',
        maxBudgetUsd: 2.0,
        maxTurns: 40,
        maxDiscussionRounds: 6,
        maxIdenticalFailures: 3,
      },
      telegramChatId: null,
      createdAt: 1700000000000,
    });
  });

  it('rejects ProjectConfig with blank rootPath', () => {
    expect(() =>
      ProjectConfigSchema.parse({
        id: 'proj_1',
        name: 'MyApp',
        rootPath: '',
        createdAt: 1700000000000,
      }),
    ).toThrow();
  });

  it('validates AgentProfile roles, providers, and defaults', () => {
    const roles = ['router', 'manager', 'specialist'] as const;
    const providers = ['openai', 'anthropic', 'google', 'openrouter', 'ollama', 'cli_agent'] as const;

    expect(LLM_PROVIDERS).toEqual(providers);

    for (const roleKind of roles) {
      for (const provider of providers) {
        const parsed = AgentProfileSchema.parse({
          id: `agent_${roleKind}_${provider}`,
          slug: `@${roleKind}`,
          name: `${roleKind} (${provider})`,
          roleKind,
          systemPrompt: 'Follow repository conventions.',
          provider,
          model: 'test-model',
        });
        expect(parsed.projectId).toBeNull();
        expect(parsed.temperature).toBe(0.2);
        expect(parsed.maxContextTokens).toBe(16000);
        expect(parsed.builtinTools).toEqual([]);
        expect(parsed.mcpServerIds).toEqual([]);
        expect(parsed.isActive).toBe(true);
        expect(parsed.cliConfig).toBeNull();
      }
    }
  });

  it('validates CliAgentConfigSchema defaults, optional fields, and CliBackendStatusSchema', () => {
    expect(CLI_AGENT_BACKENDS).toEqual(['agy', 'gemini', 'claude', 'codex', 'custom']);
    expect(CLI_EXECUTION_MODES).toEqual(['hybrid', 'autonomous_subprocess']);
    expect(CLI_EFFORT_LEVELS).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);

    const minimal = CliAgentConfigSchema.parse({ backend: 'claude' });
    expect(minimal).toEqual({
      backend: 'claude',
      executionMode: 'hybrid',
      extraArgs: [],
      reuseSession: true,
    });

    const full = CliAgentConfigSchema.parse({
      backend: 'codex',
      executionMode: 'autonomous_subprocess',
      command: '  C:/tools/codex.exe  ',
      extraArgs: ['--full-auto', '--json'],
      reuseSession: false,
      subModel: 'gpt-5-codex',
      effort: 'xhigh',
    });
    expect(full).toEqual({
      backend: 'codex',
      executionMode: 'autonomous_subprocess',
      command: 'C:/tools/codex.exe',
      extraArgs: ['--full-auto', '--json'],
      reuseSession: false,
      subModel: 'gpt-5-codex',
      effort: 'xhigh',
    });

    const agentWithCli = AgentProfileSchema.parse({
      id: 'agent_cli_1',
      slug: '@cli-dev',
      name: 'CLI Developer',
      roleKind: 'specialist',
      systemPrompt: 'Work autonomously via CLI.',
      provider: 'cli_agent',
      model: 'claude-code',
      cliConfig: { backend: 'claude', effort: 'high' },
    });
    expect(agentWithCli.cliConfig).toEqual({
      backend: 'claude',
      executionMode: 'hybrid',
      extraArgs: [],
      reuseSession: true,
      effort: 'high',
    });

    expect(() => CliAgentConfigSchema.parse({ backend: 'aider' })).toThrow();
    expect(() => CliAgentConfigSchema.parse({ backend: 'claude', executionMode: 'daemon' })).toThrow();
    expect(() => CliAgentConfigSchema.parse({ backend: 'claude', effort: 'ultra' })).toThrow();
    expect(() => CliAgentConfigSchema.parse({ backend: 'custom', command: '   ' })).toThrow();

    const status = CliBackendStatusSchema.parse({
      backend: 'gemini',
      installed: true,
      executablePath: 'C:/Program Files/nodejs/gemini.cmd',
      supportsResume: true,
      supportsJsonOutput: true,
    });
    expect(status.installed).toBe(true);
    expect(() =>
      CliBackendStatusSchema.parse({
        backend: 'gemini',
        installed: false,
        executablePath: '',
        supportsResume: false,
        supportsJsonOutput: false,
      }),
    ).toThrow();
  });

  it('rejects invalid AgentProfile role, provider, temperature, or context budget', () => {
    const base = {
      id: 'agent_1',
      slug: 'backend',
      name: 'Backend Engineer',
      roleKind: 'specialist',
      systemPrompt: 'Write clean TypeScript.',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
    };

    expect(() => AgentProfileSchema.parse({ ...base, roleKind: 'intern' })).toThrow();
    expect(() => AgentProfileSchema.parse({ ...base, provider: 'bedrock' })).toThrow();
    expect(() => AgentProfileSchema.parse({ ...base, temperature: -0.1 })).toThrow();
    expect(() => AgentProfileSchema.parse({ ...base, temperature: 2.1 })).toThrow();
    expect(() => AgentProfileSchema.parse({ ...base, maxContextTokens: 0 })).toThrow();
    expect(() => AgentProfileSchema.parse({ ...base, slug: 'bad slug with spaces' })).toThrow();
  });

  it('validates McpServerConfig transports and tool policies', () => {
    const parsed = McpServerConfigSchema.parse({
      id: 'mcp_1',
      name: 'GitHub MCP',
      transport: 'streamable_http',
      commandOrUrl: 'http://127.0.0.1:8080/mcp',
      toolPolicies: {
        list_issues: 'read_only',
        create_pr: 'external_approval',
      },
    });

    expect(parsed.projectId).toBeNull();
    expect(parsed.args).toEqual([]);
    expect(parsed.envKeys).toEqual([]);
    expect(parsed.enabled).toBe(true);
    expect(parsed.toolPolicies).toEqual({
      list_issues: 'read_only',
      create_pr: 'external_approval',
    });

    expect(() =>
      McpServerConfigSchema.parse({
        id: 'mcp_2',
        name: 'Bad',
        transport: 'grpc',
        commandOrUrl: 'http://localhost',
      }),
    ).toThrow();

    expect(() =>
      McpServerConfigSchema.parse({
        id: 'mcp_3',
        name: 'Bad Policy',
        transport: 'stdio',
        commandOrUrl: 'npx',
        toolPolicies: { drop_db: 'allow_always' },
      }),
    ).toThrow();
  });

  it('validates ThreadRecord, TaskRun, SubtaskNode, MessageRecord, MemoryChunk, ApprovalRequest, TokenLedgerEntry, and PolicyDecision', () => {
    const thread = ThreadRecordSchema.parse({
      id: 'thr_1',
      projectId: 'proj_1',
      title: 'Implement refund endpoint',
      createdAt: 1700000001000,
    });
    expect(thread.rollingSummary).toBe('');
    expect(thread.summarizedUpToMsgId).toBeNull();

    const taskRun = TaskRunSchema.parse({
      id: 'task_1',
      projectId: 'proj_1',
      threadId: 'thr_1',
      goal: 'Add refund API and tests',
      status: 'APPROVAL_REQUIRED',
      taskBranch: 'ai-office/task-1',
      baseBranch: 'main',
      createdAt: 1700000002000,
      updatedAt: 1700000003000,
    });
    expect(taskRun.spentUsd).toBe(0);
    expect(taskRun.turnCount).toBe(0);
    expect(taskRun.workingState).toEqual({});
    expect(taskRun.cbConfig.mode).toBe('enabled');

    const subtask = SubtaskNodeSchema.parse({
      id: 'sub_1',
      taskRunId: 'task_1',
      assignedAgentId: 'agent_1',
      title: 'Add unit tests',
      acceptanceCriteria: 'All vitest suites pass',
      status: 'READY',
    });
    expect(subtask.dependsOnIds).toEqual([]);
    expect(subtask.identicalFailureCount).toBe(0);
    expect(subtask.worktreePath).toBeNull();

    const message = MessageRecordSchema.parse({
      id: 'msg_1',
      threadId: 'thr_1',
      senderType: 'agent',
      senderAgentId: 'agent_1',
      visibility: 'internal_discussion',
      content: 'Should refund amount use integer cents?',
      createdAt: 1700000004000,
    });
    expect(message.taskRunId).toBeNull();
    expect(message.metadata).toEqual({});

    const chunk = MemoryChunkSchema.parse({
      id: 'mem_1',
      projectId: 'proj_1',
      sourceType: 'decision',
      content: 'Use integer cents for all monetary amounts.',
      createdAt: 1700000005000,
    });
    expect(chunk.sourceRefId).toBeNull();

    const approval = ApprovalRequestSchema.parse({
      id: 'app_1',
      taskRunId: 'task_1',
      agentId: 'agent_1',
      actionKind: 'git_push',
      payload: {
        command: 'git push origin ai-office/task-1',
        targetBranch: 'ai-office/task-1',
      },
      createdAt: 1700000006000,
    });
    expect(approval.status).toBe('PENDING');
    expect(approval.reviewerNote).toBeNull();
    expect(approval.resolvedAt).toBeNull();

    const ledger = TokenLedgerEntrySchema.parse({
      id: 'led_1',
      projectId: 'proj_1',
      agentId: 'agent_1',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      inputTokens: 1200,
      cachedInputTokens: 900,
      outputTokens: 350,
      costUsd: 0.0042,
      latencyMs: 840,
      createdAt: 1700000007000,
    });
    expect(ledger.taskRunId).toBeNull();

    const decision = PolicyDecisionSchema.parse({
      verdict: 'REQUIRE_APPROVAL',
      reason: 'Chained command contains git push',
      actionKind: 'git_push',
      matchedRule: 'chained_git_push',
      subcommands: ['npm test', 'git push origin main'],
    });
    expect(decision.verdict).toBe('REQUIRE_APPROVAL');
  });

  it('rejects invalid TaskStatus, MessageVisibility, ApprovalActionKind, and PolicyDecisionVerdict', () => {
    expect(() =>
      TaskRunSchema.parse({
        id: 'task_bad',
        projectId: 'proj_1',
        threadId: 'thr_1',
        goal: 'Goal',
        status: 'PAUSED',
        taskBranch: 'ai-office/task-bad',
        baseBranch: 'main',
        createdAt: 1,
        updatedAt: 1,
      }),
    ).toThrow();

    expect(() =>
      MessageRecordSchema.parse({
        id: 'msg_bad',
        threadId: 'thr_1',
        senderType: 'user',
        visibility: 'secret_channel',
        content: 'hi',
        createdAt: 1,
      }),
    ).toThrow();

    expect(() =>
      ApprovalRequestSchema.parse({
        id: 'app_bad',
        taskRunId: 'task_1',
        agentId: 'agent_1',
        actionKind: 'read_file',
        payload: {},
        createdAt: 1,
      }),
    ).toThrow();

    expect(() =>
      PolicyDecisionSchema.parse({
        verdict: 'WARN',
        reason: 'Unknown verdict',
      }),
    ).toThrow();
  });
});

describe('REST API DTO schemas', () => {
  it('validates project, agent, MCP server, and thread creation inputs', () => {
    const proj = CreateProjectInputSchema.parse({
      name: '  Office Repo  ',
      rootPath: 'C:/work/office',
      defaultCbConfig: { mode: 'disabled' },
    });
    expect(proj.name).toBe('Office Repo');
    expect(proj.defaultCbConfig).toEqual({ mode: 'disabled' });

    const agent = CreateAgentInputSchema.parse({
      slug: '@qa',
      name: 'QA Engineer',
      roleKind: 'specialist',
      systemPrompt: 'Write integration tests.',
      provider: 'openrouter',
      model: 'openai/gpt-4.1-mini',
    });
    expect(agent.projectId).toBeNull();
    expect(agent.temperature).toBe(0.2);
    expect(agent.cliConfig).toBeUndefined();

    const cliAgent = CreateAgentInputSchema.parse({
      slug: '@cli-qa',
      name: 'CLI QA',
      roleKind: 'specialist',
      systemPrompt: 'Run local CLI verification.',
      provider: 'cli_agent',
      model: 'claude',
      cliConfig: {
        backend: 'claude',
        executionMode: 'autonomous_subprocess',
      },
    });
    expect(cliAgent.cliConfig).toEqual({
      backend: 'claude',
      executionMode: 'autonomous_subprocess',
      extraArgs: [],
      reuseSession: true,
    });

    const mcp = CreateMcpServerInputSchema.parse({
      name: 'Local FS',
      transport: 'stdio',
      commandOrUrl: 'node',
      args: ['server.js'],
    });
    expect(mcp.enabled).toBe(true);

    const thread = CreateThreadInputSchema.parse({
      projectId: 'proj_1',
      title: 'Sprint 1',
    });
    expect(thread.title).toBe('Sprint 1');
  });

  it('supports partial hot-swap updates without injecting defaults over omitted fields', () => {
    const agentPatch = UpdateAgentInputSchema.parse({
      provider: 'ollama',
      model: 'qwen2.5-coder:14b',
      maxContextTokens: 8192,
    });
    expect(agentPatch).toEqual({
      provider: 'ollama',
      model: 'qwen2.5-coder:14b',
      maxContextTokens: 8192,
    });
    expect('temperature' in agentPatch).toBe(false);
    expect('isActive' in agentPatch).toBe(false);
    expect('cliConfig' in agentPatch).toBe(false);

    const cliPatch = UpdateAgentInputSchema.parse({
      provider: 'cli_agent',
      cliConfig: {
        backend: 'agy',
        effort: 'high',
      },
    });
    expect(cliPatch).toEqual({
      provider: 'cli_agent',
      cliConfig: {
        backend: 'agy',
        executionMode: 'hybrid',
        extraArgs: [],
        reuseSession: true,
        effort: 'high',
      },
    });

    const clearCliPatch = UpdateAgentInputSchema.parse({
      provider: 'openai',
      cliConfig: null,
    });
    expect(clearCliPatch).toEqual({
      provider: 'openai',
      cliConfig: null,
    });

    const cbPatch = UpdateTaskCircuitBreakerInputSchema.parse({
      mode: 'disabled',
    });
    expect(cbPatch).toEqual({ mode: 'disabled' });
    expect('maxBudgetUsd' in cbPatch).toBe(false);
    expect('maxTurns' in cbPatch).toBe(false);

    const mcpPatch = UpdateMcpServerInputSchema.parse({
      enabled: false,
    });
    expect(mcpPatch).toEqual({ enabled: false });
    expect('args' in mcpPatch).toBe(false);

    const projectPatch = UpdateProjectInputSchema.parse({
      telegramChatId: '123456',
    });
    expect(projectPatch).toEqual({ telegramChatId: '123456' });
  });

  it('validates PostMessageInput, ResolveApprovalInput, TaskDiffResponse, TokenMetricsSummary, and NotificationSettings', () => {
    const msg = PostMessageInputSchema.parse({
      content: 'Add refund endpoint and tests',
      targetAgentSlug: '@manager',
      circuitBreakerMode: 'disabled',
    });
    expect(msg).toEqual({
      content: 'Add refund endpoint and tests',
      targetAgentSlug: '@manager',
      circuitBreakerMode: 'disabled',
    });

    expect(() => PostMessageInputSchema.parse({ content: '   ' })).toThrow();

    const approval = ResolveApprovalInputSchema.parse({
      approved: false,
      reviewerNote: 'Keep on task branch only',
    });
    expect(approval.approved).toBe(false);

    const diff = TaskDiffResponseSchema.parse({
      taskRunId: 'task_1',
      taskBranch: 'ai-office/task-1',
      baseBranch: 'main',
      diff: 'diff --git a/src/a.ts b/src/a.ts',
      files: [
        {
          path: 'src/a.ts',
          additions: 12,
          deletions: 3,
          status: 'modified',
        },
      ],
    });
    expect(diff.files).toHaveLength(1);

    const metrics = TokenMetricsSummarySchema.parse({
      projectId: 'proj_1',
      taskRunId: 'task_1',
      totalInputTokens: 10000,
      totalCachedInputTokens: 7500,
      totalOutputTokens: 1200,
      totalCostUsd: 0.045,
      cacheHitRatio: 0.75,
      callCount: 6,
      byAgent: [
        {
          agentId: 'agent_1',
          agentSlug: '@backend',
          agentName: 'Backend',
          inputTokens: 10000,
          cachedInputTokens: 7500,
          outputTokens: 1200,
          costUsd: 0.045,
          callCount: 6,
        },
      ],
    });
    expect(metrics.cacheHitRatio).toBe(0.75);

    const notify = NotificationSettingsSchema.parse({
      telegramBotTokenConfigured: true,
      telegramChatId: '998877',
      webhookUrl: 'https://example.com/webhook',
      desktopNotificationsEnabled: true,
    });
    expect(notify.telegramBotTokenConfigured).toBe(true);

    expect(() =>
      UpdateNotificationSettingsInputSchema.parse({
        webhookUrl: 'not-a-valid-url',
      }),
    ).toThrow();
  });
});

describe('WebSocket event and command discriminated unions', () => {
  const sampleMessage = {
    id: 'msg_1',
    threadId: 'thr_1',
    taskRunId: 'task_1',
    subtaskId: null,
    senderType: 'agent' as const,
    senderAgentId: 'agent_1',
    visibility: 'internal_discussion' as const,
    content: 'Using integer cents.',
    metadata: {},
    createdAt: 1700000000000,
  };

  const sampleTaskRun = {
    id: 'task_1',
    projectId: 'proj_1',
    threadId: 'thr_1',
    goal: 'Refund API',
    status: 'RUNNING' as const,
    taskBranch: 'ai-office/task-1',
    baseBranch: 'main',
    workingState: {},
    cbConfig: {
      mode: 'enabled' as const,
      maxBudgetUsd: 2.0,
      maxTurns: 40,
      maxDiscussionRounds: 6,
      maxIdenticalFailures: 3,
    },
    spentUsd: 0.01,
    turnCount: 2,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
  };

  const sampleSubtask = {
    id: 'sub_1',
    taskRunId: 'task_1',
    assignedAgentId: 'agent_1',
    title: 'Implement route',
    acceptanceCriteria: 'Returns 200 OK',
    dependsOnIds: [],
    status: 'RUNNING' as const,
    worktreePath: '.ai-office/worktrees/sub_1',
    lastErrorHash: null,
    identicalFailureCount: 0,
    resultSummary: null,
  };

  const sampleApproval = {
    id: 'app_1',
    taskRunId: 'task_1',
    subtaskId: null,
    agentId: 'agent_1',
    actionKind: 'git_merge' as const,
    payload: { targetBranch: 'main' },
    status: 'PENDING' as const,
    reviewerNote: null,
    createdAt: 1700000000000,
    resolvedAt: null,
  };

  const sampleLedgerEntry = {
    id: 'led_1',
    projectId: 'proj_1',
    taskRunId: 'task_1',
    agentId: 'agent_1',
    provider: 'openai' as const,
    model: 'gpt-4.1',
    inputTokens: 500,
    cachedInputTokens: 200,
    outputTokens: 100,
    costUsd: 0.003,
    latencyMs: 420,
    createdAt: 1700000000000,
  };

  const sampleAgent = {
    id: 'agent_1',
    projectId: null,
    slug: '@backend',
    name: 'Backend',
    roleKind: 'specialist' as const,
    systemPrompt: 'Code cleanly.',
    provider: 'ollama' as const,
    model: 'qwen2.5-coder:14b',
    temperature: 0.2,
    maxContextTokens: 16000,
    builtinTools: ['read_file'],
    mcpServerIds: [],
    isActive: true,
  };

  it.each([
    {
      type: 'token_delta',
      projectId: 'proj_1',
      threadId: 'thr_1',
      taskRunId: 'task_1',
      subtaskId: 'sub_1',
      agentId: 'agent_1',
      delta: 'hello ',
    },
    {
      type: 'message_created',
      projectId: 'proj_1',
      threadId: 'thr_1',
      message: { ...sampleMessage, visibility: 'main_chat' as const },
    },
    {
      type: 'discussion_message',
      projectId: 'proj_1',
      threadId: 'thr_1',
      taskRunId: 'task_1',
      message: sampleMessage,
    },
    {
      type: 'tool_trace',
      projectId: 'proj_1',
      threadId: 'thr_1',
      taskRunId: 'task_1',
      subtaskId: 'sub_1',
      agentId: 'agent_1',
      toolName: 'run_shell',
      status: 'approval_required',
      summary: 'Blocked git push for approval',
      createdAt: 1700000000000,
    },
    {
      type: 'task_state_changed',
      projectId: 'proj_1',
      taskRun: sampleTaskRun,
    },
    {
      type: 'subtask_updated',
      projectId: 'proj_1',
      subtask: sampleSubtask,
    },
    {
      type: 'approval_created',
      projectId: 'proj_1',
      approval: sampleApproval,
    },
    {
      type: 'approval_resolved',
      projectId: 'proj_1',
      approval: { ...sampleApproval, status: 'APPROVED' as const, resolvedAt: 1700000009000 },
    },
    {
      type: 'cost_updated',
      projectId: 'proj_1',
      taskRunId: 'task_1',
      entry: sampleLedgerEntry,
      totalTaskUsd: 0.013,
    },
    {
      type: 'agent_updated',
      projectId: 'proj_1',
      agent: sampleAgent,
    },
  ])('parses WsServerEvent of type $type', (event) => {
    const parsed = WsServerEventSchema.parse(event);
    expect(parsed.type).toBe(event.type);
  });

  it('rejects malformed WsServerEvent payloads', () => {
    expect(() => WsServerEventSchema.parse({ type: 'unknown_event' })).toThrow();
    expect(() =>
      WsServerEventSchema.parse({
        type: 'discussion_message',
        projectId: 'proj_1',
        threadId: 'thr_1',
        message: sampleMessage,
      }),
    ).toThrow();
    expect(() =>
      WsServerEventSchema.parse({
        type: 'tool_trace',
        projectId: 'proj_1',
        threadId: 'thr_1',
        agentId: 'agent_1',
        toolName: 'bash',
        status: 'exploding',
        summary: 'oops',
        createdAt: 1,
      }),
    ).toThrow();
  });

  it('parses all WsClientCommand variants and rejects invalid commands', () => {
    expect(
      WsClientCommandSchema.parse({ type: 'subscribe_project', projectId: 'proj_1' }),
    ).toEqual({ type: 'subscribe_project', projectId: 'proj_1' });

    expect(
      WsClientCommandSchema.parse({ type: 'unsubscribe_project', projectId: 'proj_1' }),
    ).toEqual({ type: 'unsubscribe_project', projectId: 'proj_1' });

    expect(WsClientCommandSchema.parse({ type: 'ping', timestamp: 123 })).toEqual({
      type: 'ping',
      timestamp: 123,
    });

    expect(() =>
      WsClientCommandSchema.parse({ type: 'subscribe_project', projectId: '' }),
    ).toThrow();

    expect(() => WsClientCommandSchema.parse({ type: 'shutdown' })).toThrow();
  });
});

describe('Local mode schemas and helpers', () => {
  it('identifies only ollama and cli_agent as local providers', () => {
    expect(LOCAL_LLM_PROVIDERS).toEqual(['ollama', 'cli_agent']);
    expect(LocalLlmProviderSchema.parse('ollama')).toBe('ollama');
    expect(LocalLlmProviderSchema.parse('cli_agent')).toBe('cli_agent');
    expect(() => LocalLlmProviderSchema.parse('openai')).toThrow();

    expect(isLocalProvider('ollama')).toBe(true);
    expect(isLocalProvider('cli_agent')).toBe(true);
    expect(isLocalProvider('openai')).toBe(false);
    expect(isLocalProvider('anthropic')).toBe(false);
    expect(isLocalProvider('google')).toBe(false);
    expect(isLocalProvider('openrouter')).toBe(false);
  });

  it('validates OllamaDiscoveryResultSchema and PostMessageInputSchema.localOnly', () => {
    const discovery = OllamaDiscoveryResultSchema.parse({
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
    });
    expect(discovery.models).toHaveLength(1);
    expect(discovery.models[0]?.name).toBe('qwen2.5-coder:7b');

    const msg = PostMessageInputSchema.parse({
      content: 'Merhaba yerel ekip',
      localOnly: true,
    });
    expect(msg.localOnly).toBe(true);
  });
});
