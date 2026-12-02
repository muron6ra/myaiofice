import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentProfile } from '@myaioffice/shared';
import { MockLanguageModelV1 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { OfficeDatabase, createRepositories } from '../../src/db/index.js';
import {
  CliAgentRunner,
  EmbeddingService,
  LlmGateway,
  ModelRegistry,
  type CliProcessCall,
  type CliProcessOutput,
} from '../../src/llm/index.js';
import {
  CircuitBreaker,
  DiscussionRoom,
  OfficeOrchestrator,
} from '../../src/orchestrator/index.js';
import {
  ContextAssembler,
  HybridRrfStore,
  ProjectDigestBuilder,
} from '../../src/memory/index.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

describe('@myaioffice/core Orchestrator + CLI Agent Integration', () => {
  const openDbs: OfficeDatabase[] = [];
  const tempDirs: string[] = [];

  function makeDb() {
    const db = new OfficeDatabase(':memory:');
    openDbs.push(db);
    return { db, repos: createRepositories(db) };
  }

  async function createTempRepo(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'myaioffice-cli-orch-'));
    tempDirs.push(dir);
    await git(dir, 'init', '-b', 'main');
    await git(dir, 'config', 'user.name', 'Test User');
    await git(dir, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(dir, 'README.md'), '# CLI Repo\n', 'utf8');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-m', 'init');
    return dir;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('wires cliSessionKey, worktreePath cwd, session resume delta prompting, and TaskWorkingState.cliSessions in TaskDagScheduler', { timeout: 20_000 }, async () => {
    const repoRoot = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'CliOrch', rootPath: repoRoot });
    const thread = repos.threads.create({ projectId: project.id, title: 'CLI Task' });

    const [, manager] = repos.agents.seedDefaultAgents();
    const cliDev = repos.agents.create({
      projectId: project.id,
      slug: '@cli-worker',
      name: 'CLI Worker',
      roleKind: 'specialist',
      systemPrompt: 'STATIC_LAYER1_CLI_WORKER_PERSONA',
      provider: 'cli_agent',
      model: 'gemini-2.5-pro',
      temperature: 0.1,
      maxContextTokens: 16000,
      builtinTools: ['read_file', 'write_file', 'complete_subtask'],
      mcpServerIds: [],
      isActive: true,
      cliConfig: {
        backend: 'agy',
        executionMode: 'hybrid',
        extraArgs: [],
        reuseSession: true,
        subModel: 'gemini-2.5-pro',
        effort: 'medium',
      },
    });

    const cliCalls: CliProcessCall[] = [];
    let cliTurn = 0;

    const cliRunner = new CliAgentRunner({
      processRunner: async (call): Promise<CliProcessOutput> => {
        cliCalls.push(call);
        cliTurn += 1;
        if (cliTurn === 1) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              session_id: 'orch-agy-sess-1',
              result: JSON.stringify({
                thought: 'Creating output.txt via MyAiOffice write_file tool',
                toolCalls: [
                  {
                    toolName: 'write_file',
                    args: { path: 'output.txt', content: 'created-by-cli-hybrid\n' },
                  },
                ],
                finalText: '',
              }),
              usage: { input_tokens: 500, output_tokens: 45 },
            }),
          };
        }
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            session_id: 'orch-agy-sess-1',
            result: JSON.stringify({
              thought: 'File written cleanly, completing subtask',
              toolCalls: [
                {
                  toolName: 'complete_subtask',
                  args: {
                    summary: 'Created output.txt via hybrid CLI agent',
                    testsPassed: true,
                    testOutputSummary: 'PASSED',
                  },
                },
              ],
              finalText: 'Done.',
            }),
            usage: { input_tokens: 85, output_tokens: 30 },
          }),
        };
      },
    });

    // Override non-cli agents (manager) with a mock model while letting cli_agent hit CliAgentRunner!
    const hybridRegistry = new ModelRegistry({
      cliAgentRunner: cliRunner,
      customLanguageModelFactory: (agent: AgentProfile, runtimeCtx) => {
        if (agent.provider === 'cli_agent') {
          return new ModelRegistry({ cliAgentRunner: cliRunner }).resolveLanguageModel(
            agent,
            runtimeCtx,
          );
        }
        return new MockLanguageModelV1({
          provider: 'anthropic.mock',
          modelId: agent.model,
          doGenerate: async () => ({
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'stop',
            usage: { promptTokens: 100, completionTokens: 40 },
            text: JSON.stringify({
              planSummary: 'Delegate to CLI worker',
              subtasks: [
                {
                  key: 's1',
                  assignedAgentSlug: '@cli-worker',
                  title: 'Write output.txt',
                  acceptanceCriteria: 'output.txt exists',
                  dependsOnKeys: [],
                },
              ],
            }),
          }),
        });
      },
    });

    const llmGateway = new LlmGateway({
      agentRepo: repos.agents,
      ledgerRepo: repos.ledger,
      modelRegistry: hybridRegistry,
    });

    const orchestrator = new OfficeOrchestrator({
      db,
      repos,
      llmGateway,
      embeddingService: new EmbeddingService(),
    });

    const res = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: `/gorev @${manager!.slug.replace('@', '')} write output.txt`,
    });

    const completed = await orchestrator.waitForTask(res.taskRun!.id);
    expect(completed.status).toBe('COMPLETED');
    expect(cliCalls).toHaveLength(2);

    // Verify worktreePath passed as cwd & session resume used on turn 2
    const call1 = cliCalls[0]!;
    const call2 = cliCalls[1]!;
    expect(call1.cwd).toBeTruthy();
    expect(call1.cwd).not.toBe(repoRoot);
    expect(call2.cwd).toBe(call1.cwd);
    expect(call2.args).toContain('-c');
    expect(call2.args).not.toContain('--resume');

    const prompt1 = call1.args.find((a) => a.startsWith('-p='))!.slice(3);
    const prompt2 = call2.args.find((a) => a.startsWith('-p='))!.slice(3);
    expect(prompt1).toContain('STATIC_LAYER1_CLI_WORKER_PERSONA');
    expect(prompt2).not.toContain('STATIC_LAYER1_CLI_WORKER_PERSONA');
    expect(prompt2).toContain('ToolResult write_file');

    // Verify TaskWorkingState.cliSessions persisted the sessionKey -> sessionId mapping
    const subtasks = repos.tasks.listSubtasks(completed.id);
    expect(subtasks).toHaveLength(1);
    const expectedKey = `${completed.id}:${subtasks[0]!.id}:${cliDev.id}`;
    expect(completed.workingState.cliSessions).toEqual({
      [expectedKey]: 'orch-agy-sess-1',
    });

    // Verify LedgerRepo recorded $0 cost for cli_agent turns
    const cliLedgerEntries = repos.ledger
      .listByTask(completed.id)
      .filter((e) => e.provider === 'cli_agent');
    expect(cliLedgerEntries).toHaveLength(2);
    expect(cliLedgerEntries.every((e) => e.costUsd === 0)).toBe(true);
    expect(cliLedgerEntries[0]!.inputTokens).toBe(500);
    expect(cliLedgerEntries[1]!.inputTokens).toBe(85);

    // Verify task branch received output.txt while main stayed clean
    expect(existsSync(join(repoRoot, 'output.txt'))).toBe(false);
    const branchFile = await git(repoRoot, 'show', `${completed.taskBranch}:output.txt`);
    expect(branchFile).toBe('created-by-cli-hybrid');
  });

  it('wires cliSessionKey, worktreePath, and TaskWorkingState.cliSessions in DiscussionRoom', { timeout: 20_000 }, async () => {
    const repoRoot = await createTempRepo();
    const { repos } = makeDb();
    const project = repos.projects.create({ name: 'CliDisc', rootPath: repoRoot });
    const thread = repos.threads.create({ projectId: project.id, title: 'Discussion Thread' });
    const task = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Discuss API contract',
      baseBranch: 'main',
    });

    const caller = repos.agents.create({
      projectId: project.id,
      slug: '@caller',
      name: 'Caller',
      roleKind: 'specialist',
      systemPrompt: 'Caller',
      provider: 'openai',
      model: 'gpt-4o-mini',
    });
    const cliReviewer = repos.agents.create({
      projectId: project.id,
      slug: '@cli-reviewer',
      name: 'CLI Reviewer',
      roleKind: 'specialist',
      systemPrompt: 'STATIC_REVIEWER_PERSONA',
      provider: 'cli_agent',
      model: 'claude-sonnet-4-5',
      builtinTools: [],
      cliConfig: {
        backend: 'claude',
        executionMode: 'hybrid',
        extraArgs: [],
        reuseSession: true,
        subModel: 'claude-sonnet-4-5',
      },
    });
    const subtask = repos.tasks.createSubtask({
      taskRunId: task.id,
      assignedAgentId: caller.id,
      title: 'Implement API',
      acceptanceCriteria: 'Clean REST contract',
      status: 'RUNNING',
    });

    const calls: CliProcessCall[] = [];
    const cliRunner = new CliAgentRunner({
      processRunner: async (call): Promise<CliProcessOutput> => {
        calls.push(call);
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            session_id: 'disc-claude-1',
            result: calls.length === 1 ? 'Use REST v2.' : 'Also paginate with cursors.',
            usage: { input_tokens: 200, output_tokens: 20 },
          }),
        };
      },
    });

    const embeddingService = new EmbeddingService();
    const hybridRrfStore = new HybridRrfStore({
      memoryRepo: repos.memory,
      embeddingService,
    });
    const contextAssembler = new ContextAssembler({
      projectDigestBuilder: new ProjectDigestBuilder(repos.projects),
      agentRepo: repos.agents,
      threadRepo: repos.threads,
      messageRepo: repos.messages,
      hybridRrfStore,
    });
    const llmGateway = new LlmGateway({
      agentRepo: repos.agents,
      ledgerRepo: repos.ledger,
      modelRegistry: new ModelRegistry({ cliAgentRunner: cliRunner }),
    });
    const discussionRoom = new DiscussionRoom({
      agentRepo: repos.agents,
      taskRepo: repos.tasks,
      messageRepo: repos.messages,
      approvalRepo: repos.approvals,
      contextAssembler,
      llmGateway,
      circuitBreaker: new CircuitBreaker({ taskRepo: repos.tasks }),
    });

    const r1 = await discussionRoom.askAgent({
      project,
      taskRun: task,
      fromAgent: caller,
      fromSubtaskId: subtask.id,
      targetAgentSlug: '@cli-reviewer',
      question: 'Which API version?',
      worktreePath: repoRoot,
    });
    expect(r1.answer).toBe('Use REST v2.');

    const r2 = await discussionRoom.askAgent({
      project,
      taskRun: task,
      fromAgent: caller,
      fromSubtaskId: subtask.id,
      targetAgentSlug: '@cli-reviewer',
      question: 'What about pagination?',
      worktreePath: repoRoot,
    });
    expect(r2.answer).toBe('Also paginate with cursors.');

    expect(calls).toHaveLength(2);
    expect(calls[0]!.cwd).toBe(repoRoot);
    expect(calls[1]!.args).toContain('--resume');
    expect(calls[1]!.args).toContain('disc-claude-1');

    const prompt2 = calls[1]!.args[calls[1]!.args.indexOf('-p') + 1]!;
    expect(prompt2).not.toContain('STATIC_REVIEWER_PERSONA');
    expect(prompt2).toContain('What about pagination?');

    const updatedTask = repos.tasks.getTask(task.id)!;
    expect(updatedTask.workingState.cliSessions).toEqual({
      [`${task.id}:discussion:${subtask.id}:${cliReviewer.id}`]: 'disc-claude-1',
    });
  });

  it('direct chat with @agy sends ONLY the raw user message, runs in project rootPath with --mode auto, uses -c on turn 2, and streams plain text reply', { timeout: 20_000 }, async () => {
    const repoRoot = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'AgyChatOrch', rootPath: repoRoot });
    const thread = repos.threads.create({ projectId: project.id, title: 'Chat' });
    repos.agents.seedDefaultAgents();

    const agy = repos.agents.create({
      projectId: project.id,
      slug: '@agy',
      name: 'Agy Chat',
      roleKind: 'specialist',
      systemPrompt: 'AGY_ROLE_PROMPT_MUST_NOT_LEAK_INTO_CHAT',
      provider: 'cli_agent',
      model: 'agy-cli',
      builtinTools: ['read_file', 'write_file'],
      cliConfig: {
        backend: 'agy',
        executionMode: 'hybrid',
        extraArgs: [],
        reuseSession: true,
        effort: 'high',
      },
    });

    for (let i = 0; i < 5; i += 1) {
      repos.messages.append({
        threadId: thread.id,
        senderType: i % 2 === 0 ? 'user' : 'agent',
        visibility: 'main_chat',
        content: `prior-chat-history-${i}`,
      });
    }

    const calls: CliProcessCall[] = [];
    const cliRunner = new CliAgentRunner({
      processRunner: async (call): Promise<CliProcessOutput> => {
        calls.push(call);
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            response: calls.length === 1 ? 'Merhaba! Ben Agy.' : 'Ikinci tur cevabi.',
          }),
        };
      },
    });

    const llmGateway = new LlmGateway({
      agentRepo: repos.agents,
      ledgerRepo: repos.ledger,
      modelRegistry: new ModelRegistry({ cliAgentRunner: cliRunner }),
    });

    const orchestrator = new OfficeOrchestrator({
      db,
      repos,
      llmGateway,
      embeddingService: new EmbeddingService(),
      streaming: true,
    });

    const r1 = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '@agy merhaba',
    });

    expect(r1.taskRun).toBeUndefined();
    expect(r1.directReplyMessage?.senderAgentId).toBe(agy.id);
    expect(r1.directReplyMessage?.content).toBe('Merhaba! Ben Agy.');
    expect(repos.tasks.listByProject(project.id)).toHaveLength(0);

    expect(calls).toHaveLength(1);
    const call1 = calls[0]!;
    expect(call1.cwd).toBe(repoRoot);
    expect(call1.args).not.toContain('-c');
    expect(call1.args).not.toContain('--resume');
    expect(call1.args).not.toContain('--effort');
    expect(call1.args[call1.args.indexOf('--mode') + 1]).toBe('auto');
    expect(call1.args.at(-1)).toBe('-p=@agy merhaba');
    const prompt1 = call1.args.at(-1)!.slice(3);
    expect(prompt1).toBe('@agy merhaba');
    expect(prompt1).not.toContain('AGY_ROLE_PROMPT_MUST_NOT_LEAK_INTO_CHAT');
    expect(prompt1).not.toContain('prior-chat-history');
    expect(prompt1).not.toContain('[Tool Calling Contract]');

    const r2 = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '@agy devam et',
    });

    expect(r2.taskRun).toBeUndefined();
    expect(r2.directReplyMessage?.senderAgentId).toBe(agy.id);
    expect(r2.directReplyMessage?.content).toBe('Ikinci tur cevabi.');

    expect(calls).toHaveLength(2);
    const call2 = calls[1]!;
    expect(call2.cwd).toBe(repoRoot);
    expect(call2.args).toContain('-c');
    expect(call2.args).not.toContain('--resume');
    expect(call2.args.indexOf('-c')).toBeLessThan(call2.args.indexOf('-p=@agy devam et'));
    expect(call2.args.at(-1)).toBe('-p=@agy devam et');
  });
});
