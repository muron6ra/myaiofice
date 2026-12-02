import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentProfile, WsServerEvent } from '@myaioffice/shared';
import type { LanguageModelV1CallOptions } from '@ai-sdk/provider';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { OfficeDatabase, createRepositories } from '../../src/db/index.js';
import { LOCAL_WORKSPACE_BRANCH, WorktreeManager } from '../../src/git/index.js';
import {
  CliAgentRunner,
  EmbeddingService,
  LlmGateway,
  ModelRegistry,
  type CliProcessCall,
  type CliProcessOutput,
} from '../../src/llm/index.js';
import { estimateTokens } from '../../src/memory/index.js';
import { McpHub } from '../../src/mcp/index.js';
import {
  CircuitBreaker,
  OfficeOrchestrator,
  RouterService,
} from '../../src/orchestrator/index.js';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

describe('@myaioffice/core Autonomous Orchestrator Engine (Wave 3)', () => {
  const openDbs: OfficeDatabase[] = [];
  const tempDirs: string[] = [];

  function makeDb() {
    const db = new OfficeDatabase(':memory:');
    openDbs.push(db);
    return { db, repos: createRepositories(db) };
  }

  async function createTempRepo(initialFiles?: Record<string, string>): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'myaioffice-orch-test-'));
    tempDirs.push(dir);

    await git(dir, 'init', '-b', 'main');
    await git(dir, 'config', 'user.name', 'Test User');
    await git(dir, 'config', 'user.email', 'test@example.com');

    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'temp-proj', version: '1.0.0', type: 'module' }, null, 2),
      'utf8',
    );
    writeFileSync(join(dir, 'README.md'), '# Temp Project\n', 'utf8');
    if (initialFiles) {
      for (const [rel, content] of Object.entries(initialFiles)) {
        writeFileSync(join(dir, rel), content, 'utf8');
      }
    }

    await git(dir, 'add', '.');
    await git(dir, 'commit', '-m', 'initial commit');
    return dir;
  }

  function makeOrchestratorHarness(
    db: OfficeDatabase,
    modelFactory: (agent: AgentProfile, options: LanguageModelV1CallOptions) => Promise<any>,
  ) {
    const repos = createRepositories(db);
    const registry = new ModelRegistry({
      customLanguageModelFactory: (agent) =>
        new MockLanguageModelV1({
          provider: `${agent.provider}.mock`,
          modelId: agent.model,
          doGenerate: async (options) => modelFactory(agent, options),
        }),
    });
    const llmGateway = new LlmGateway({
      agentRepo: repos.agents,
      ledgerRepo: repos.ledger,
      modelRegistry: registry,
    });
    const embeddingService = new EmbeddingService();
    const orchestrator = new OfficeOrchestrator({
      db,
      repos,
      llmGateway,
      embeddingService,
    });

    return { repos, registry, llmGateway, embeddingService, orchestrator };
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('Scenario 1: @qa mention routes directly to QA without calling Router LLM (usedRouterLlm === false)', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'RouteProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Main' });
    repos.agents.seedDefaultAgents();

    let routerCalls = 0;
    let qaCalls = 0;

    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.roleKind === 'router') {
        routerCalls += 1;
        throw new Error('Router LLM must NOT be called when @qa is mentioned');
      }
      if (agent.slug === '@qa') {
        qaCalls += 1;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 100, completionTokens: 25 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: `qa-done-${qaCalls}`,
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'QA verified endpoints cleanly.',
                testsPassed: true,
                testOutputSummary: 'All checks green',
              }),
            },
          ],
        };
      }
      throw new Error(`Unexpected agent call: ${agent.slug}`);
    });

    const routerService = orchestrator.getRouterService();
    expect(routerService).toBeInstanceOf(RouterService);

    const decision = await routerService.classifyAndRoute({
      project,
      threadId: thread.id,
      content: '/gorev @qa please verify the auth endpoints',
    });

    expect(decision.route).toBe('ASSIGN_SPECIALIST');
    expect(decision.targetAgent?.slug).toBe('@qa');
    expect(decision.usedRouterLlm).toBe(false);
    expect(routerCalls).toBe(0);

    const handled = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @qa verify the repository health',
    });
    expect(handled.taskRun).toBeDefined();

    const settled = await orchestrator.waitForTask(handled.taskRun!.id);
    expect(settled.status).toBe('COMPLETED');
    expect(routerCalls).toBe(0);
    expect(qaCalls).toBe(1);
  });

  it('Scenario 2: malformed JSON or unknown targetAgentSlug from Router LLM safely falls back to CHAT without throwing', async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'MalformedRouterProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Main' });
    repos.agents.seedDefaultAgents();

    const badOutputs = [
      'Here is my decision: { not valid json !!!',
      '{"route": "ASSIGN_SPECIALIST"}',
      '{"route": "ASSIGN_SPECIALIST", "targetAgentSlug": "@ghost", "reason": "unknown"}',
    ];
    let idx = 0;

    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.roleKind === 'router') {
        const text = badOutputs[idx++] ?? 'garbage';
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 60, completionTokens: 15 },
          text,
        };
      }
      if (agent.roleKind === 'manager') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 120, completionTokens: 40 },
          text: JSON.stringify({
            subtasks: [
              {
                key: 'fix',
                assignedAgentSlug: '@backend',
                title: 'Investigate task',
                acceptanceCriteria: 'Complete investigation',
                dependsOnKeys: [],
              },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'tool-calls',
        usage: { promptTokens: 80, completionTokens: 20 },
        toolCalls: [
          {
            toolCallType: 'function',
            toolCallId: 'done-1',
            toolName: 'complete_subtask',
            args: JSON.stringify({
              summary: 'Completed fallback task.',
              testsPassed: true,
              testOutputSummary: 'ok',
            }),
          },
        ],
      };
    });

    const routerService = orchestrator.getRouterService();
    const d1 = await routerService.classifyAndRoute({
      project,
      threadId: thread.id,
      content: 'Investigate payment latency',
    });
    expect(d1.route).toBe('CHAT');
    expect(d1.targetAgent?.roleKind).toBe('manager');
    expect(d1.usedRouterLlm).toBe(true);

    const d2 = await routerService.classifyAndRoute({
      project,
      threadId: thread.id,
      content: 'Missing targetAgentSlug check',
    });
    expect(d2.route).toBe('CHAT');
    expect(d2.usedRouterLlm).toBe(true);

    const res = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev Handle unknown router slug gracefully',
    });
    expect(res.taskRun).toBeDefined();
    const done = await orchestrator.waitForTask(res.taskRun!.id);
    expect(done.status).toBe('COMPLETED');
  });

  it('Scenario 3: full autonomous DAG on temp Git repo with ask_agent, real test execution, isolated task branch, APPROVAL_REQUIRED, rejection feedback, and approved merge to main', { timeout: 30_000 }, async () => {
    const repoDir = await createTempRepo();
    const mainShaBefore = await git(repoDir, 'rev-parse', 'main');

    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'FullLoopProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Feature Thread' });
    repos.agents.seedDefaultAgents();

    let backendTurn = 0;
    let qaTurn = 0;
    const events: WsServerEvent[] = [];

    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.roleKind === 'router') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 50, completionTokens: 20 },
          text: JSON.stringify({
            route: 'ESCALATE_MANAGER',
            reason: 'Multi-step feature implementation requires manager DAG planning',
          }),
        };
      }

      if (agent.roleKind === 'manager') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 150, completionTokens: 80 },
          text: JSON.stringify({
            subtasks: [
              {
                key: 'impl',
                assignedAgentSlug: '@backend',
                title: 'Implement add helper',
                acceptanceCriteria: 'Create math.mjs exporting add(a, b) and verify via node',
                dependsOnKeys: [],
              },
              {
                key: 'verify',
                assignedAgentSlug: '@qa',
                title: 'Verify and request merge approval',
                acceptanceCriteria: 'Verify math.mjs works and request merge to main',
                dependsOnKeys: ['impl'],
              },
            ],
          }),
        };
      }

      if (agent.slug === '@frontend') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 90, completionTokens: 25 },
          text: 'Export named function add(a, b) returning a numeric sum.',
        };
      }

      if (agent.slug === '@backend') {
        backendTurn += 1;
        if (backendTurn === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 120, completionTokens: 30 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'be-ask',
                toolName: 'ask_agent',
                args: JSON.stringify({
                  targetAgentSlug: '@frontend',
                  question: 'What export signature do callers expect for add?',
                }),
              },
            ],
          };
        }
        if (backendTurn === 2) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 140, completionTokens: 35 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'be-write',
                toolName: 'write_file',
                args: JSON.stringify({
                  path: 'math.mjs',
                  content: 'export function add(a, b) {\n  return a + b;\n}\n',
                }),
              },
            ],
          };
        }
        if (backendTurn === 3) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 150, completionTokens: 35 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'be-test',
                toolName: 'run_command',
                args: JSON.stringify({
                  command:
                    'node -e "import(\'./math.mjs\').then(m => { if (m.add(2, 3) !== 5) process.exit(1); console.log(\'TEST_OK\'); })"',
                }),
              },
            ],
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 160, completionTokens: 25 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'be-complete',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Implemented math.mjs add(a, b) and verified unit check.',
                testsPassed: true,
                testOutputSummary: 'TEST_OK',
              }),
            },
          ],
        };
      }

      if (agent.slug === '@qa') {
        qaTurn += 1;
        if (qaTurn === 1) {
          // Verify math.mjs exists from merged subtask-impl and trigger PolicyGate approval via git push
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 130, completionTokens: 30 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'qa-read',
                toolName: 'read_file',
                args: JSON.stringify({ path: 'math.mjs' }),
              },
            ],
          };
        }
        if (qaTurn === 2) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 140, completionTokens: 30 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'qa-push-req',
                toolName: 'run_command',
                args: JSON.stringify({
                  command: 'git push origin HEAD',
                }),
              },
            ],
          };
        }
        if (qaTurn === 3) {
          // After rejection feedback, add a test file and request git_merge approval
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 150, completionTokens: 35 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'qa-write-test',
                toolName: 'write_file',
                args: JSON.stringify({
                  path: 'math.test.mjs',
                  content:
                    "import assert from 'node:assert/strict';\nimport { add } from './math.mjs';\nassert.equal(add(10, 20), 30);\n",
                }),
              },
            ],
          };
        }
        if (qaTurn === 4) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 160, completionTokens: 30 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'qa-complete',
                toolName: 'complete_subtask',
                args: JSON.stringify({
                  summary: 'Added regression test math.test.mjs after revision.',
                  testsPassed: true,
                  testOutputSummary: 'Assertions passed',
                }),
              },
            ],
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 110, completionTokens: 25 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'qa-merge-req',
              toolName: 'request_external_action',
              args: JSON.stringify({
                actionKind: 'git_merge',
                summary: 'Merge verified task branch into main',
                commandOrPayload: { targetBranch: 'main' },
              }),
            },
          ],
        };
      }

      throw new Error(`Unexpected agent ${agent.slug}`);
    });

    orchestrator.onEvent((ev) => events.push(ev));

    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev Implement math.add and validate it',
    });
    expect(taskRun).toBeDefined();

    // Pause at PolicyGate ApprovalRequiredError (git push)
    const paused1 = await orchestrator.waitForTask(taskRun!.id);
    expect(paused1.status).toBe('APPROVAL_REQUIRED');

    // main must still have ZERO commits or files from task
    expect(await git(repoDir, 'rev-parse', 'main')).toBe(mainShaBefore);
    expect(existsSync(join(repoDir, 'math.mjs'))).toBe(false);

    // Task branch HAS backend's merged math.mjs
    const taskDiff = await orchestrator.getTaskDiff(taskRun!.id);
    expect(taskDiff.files.map((f) => f.path)).toContain('math.mjs');

    // Verify internal discussion happened and stayed out of main_chat
    const discussions = repos.messages.listByThread(thread.id, {
      visibility: 'internal_discussion',
    });
    expect(discussions.length).toBe(2);
    expect(discussions[0]?.content).toContain('signature');
    expect(discussions[1]?.content).toContain('numeric sum');

    const mainChatBeforeReject = repos.messages.listByThread(thread.id, {
      visibility: 'main_chat',
    });
    expect(mainChatBeforeReject.some((m) => m.content.includes('numeric sum'))).toBe(false);

    // Reject first approval with reviewerNote -> resumes agent to revise
    const pending1 = repos.approvals.listPending(project.id);
    expect(pending1).toHaveLength(1);
    expect(pending1[0]?.actionKind).toBe('git_push');

    const rejected = await orchestrator.resumeAfterApproval({
      approvalId: pending1[0]!.id,
      approved: false,
      reviewerNote: 'Add a math.test.mjs test file before pushing',
    });
    expect(rejected.status).toBe('REJECTED');

    // QA completes revision -> task branch now has both math.mjs and math.test.mjs
    const afterRevision = await orchestrator.waitForTask(taskRun!.id);
    expect(afterRevision.status).toBe('COMPLETED');
    expect(await git(repoDir, 'rev-parse', 'main')).toBe(mainShaBefore);

    // Now test explicit approved git_merge into main via request_external_action approval
    const qaAgent = repos.agents.getBySlug(project.id, '@qa')!;
    const mergeApproval = repos.approvals.create({
      taskRunId: taskRun!.id,
      agentId: qaAgent.id,
      actionKind: 'git_merge',
      payload: { targetBranch: 'main', sourceBranch: afterRevision.taskBranch },
    });
    repos.tasks.updateTaskStatus(taskRun!.id, 'APPROVAL_REQUIRED');

    const resolvedMerge = await orchestrator.resumeAfterApproval({
      approvalId: mergeApproval.id,
      approved: true,
      reviewerNote: 'LGTM',
    });
    expect(resolvedMerge.status).toBe('APPROVED');

    const finalTask = await orchestrator.waitForTask(taskRun!.id);
    expect(finalTask.status).toBe('COMPLETED');
    expect(await git(repoDir, 'rev-parse', 'main')).not.toBe(mainShaBefore);
    expect(existsSync(join(repoDir, 'math.mjs'))).toBe(true);
    expect(existsSync(join(repoDir, 'math.test.mjs'))).toBe(true);
    expect(events.some((e) => e.type === 'discussion_message')).toBe(true);
    expect(events.some((e) => e.type === 'approval_created')).toBe(true);
    expect(events.some((e) => e.type === 'approval_resolved')).toBe(true);
    expect(events.some((e) => e.type === 'tool_trace')).toBe(true);
    expect(events.some((e) => e.type === 'cost_updated')).toBe(true);
  });

  it('Scenario 4: identical test failure 3x trips CIRCUIT_BROKEN when enabled, and updateCircuitBreaker({ mode: "disabled" }) resumes to COMPLETED even after further failures', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'CbProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'CB Thread' });
    repos.agents.seedDefaultAgents();

    let backendAttempts = 0;
    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.slug === '@backend') {
        backendAttempts += 1;
        // Turns 1..4 fail with identical error signature (varying timestamps, UUIDs, paths, line numbers)
        if (backendAttempts <= 4) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 90, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: `cb-fail-${backendAttempts}`,
                toolName: 'complete_subtask',
                args: JSON.stringify({
                  summary: 'Tests failed',
                  testsPassed: false,
                  testOutputSummary: `[2026-11-26T10:0${backendAttempts}:12.345Z] req=123e4567-e89b-12d3-a456-42661417400${backendAttempts} Error: Assertion failed in C:\\temp\\.ai-office\\worktrees\\sub-${backendAttempts}\\src\\app.ts:${10 + backendAttempts}:5`,
                }),
              },
            ],
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 100, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'cb-pass',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Fixed and tests passed!',
                testsPassed: true,
                testOutputSummary: '1 passed',
              }),
            },
          ],
        };
      }
      throw new Error(`Unexpected agent ${agent.slug}`);
    });

    // Quick unit check on CircuitBreaker signature normalization too
    const cb = new CircuitBreaker({ taskRepo: repos.tasks });
    const sigA = cb.normalizeErrorSignature(
      '2026-11-26T10:01:00Z 123e4567-e89b-12d3-a456-426614174000 C:\\repo\\file.ts:12:4 Expected true',
    );
    const sigB = cb.normalizeErrorSignature(
      '2026-11-26T10:09:59Z 999e4567-e89b-12d3-a456-426614174999 /other/repo/file.ts:88:19 Expected true',
    );
    expect(sigA).toBe(sigB);

    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend fix flaky assertion',
      circuitBreakerMode: 'enabled',
    });
    expect(taskRun).toBeDefined();

    const broken = await orchestrator.waitForTask(taskRun!.id);
    expect(broken.status).toBe('CIRCUIT_BROKEN');
    expect(backendAttempts).toBe(3);

    const subtasksAfterTrip = repos.tasks.listSubtasks(taskRun!.id);
    expect(subtasksAfterTrip[0]?.identicalFailureCount).toBe(3);

    // Disable circuit breaker -> resumes cleanly, survives 4th failure, completes on 5th turn
    await orchestrator.updateCircuitBreaker(taskRun!.id, { mode: 'disabled' });
    const completed = await orchestrator.waitForTask(taskRun!.id);
    expect(completed.status).toBe('COMPLETED');
    expect(completed.cbConfig.mode).toBe('disabled');
    expect(backendAttempts).toBe(5);
  });

  it('Scenario 5: CrashRecoveryService recovers interrupted RUNNING task and RUNNING subtask from SQLite to COMPLETED', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'CrashProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Crash Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;

    // Simulate process crash while TaskRun and SubtaskNode were RUNNING with a stale worktreePath
    const crashedTask = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Resume after daemon crash',
      status: 'RUNNING',
      baseBranch: 'main',
    });
    const crashedSub = repos.tasks.createSubtask({
      taskRunId: crashedTask.id,
      assignedAgentId: backend.id,
      title: 'Recovered backend subtask',
      acceptanceCriteria: 'Write recovered.txt and pass',
      status: 'RUNNING',
      worktreePath: join(repoDir, '.ai-office', 'worktrees', 'stale-nonexistent'),
    });

    const events: WsServerEvent[] = [];
    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.id === backend.id) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 110, completionTokens: 25 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'rec-done',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Recovered and completed cleanly.',
                testsPassed: true,
                testOutputSummary: 'ok',
              }),
            },
          ],
        };
      }
      throw new Error(`Unexpected agent ${agent.slug}`);
    });

    orchestrator.onEvent((ev) => events.push(ev));

    const recovered = await orchestrator.recoverOnStartup();
    expect(recovered.map((t) => t.id)).toContain(crashedTask.id);

    // Subtask reset to READY event emitted during recovery
    expect(
      events.some(
        (ev) =>
          ev.type === 'subtask_updated' &&
          ev.subtask.id === crashedSub.id &&
          ev.subtask.status === 'READY',
      ),
    ).toBe(true);

    const completed = await orchestrator.waitForTask(crashedTask.id);
    expect(completed.status).toBe('COMPLETED');
    const finalSub = repos.tasks.getSubtask(crashedSub.id);
    expect(finalSub?.status).toBe('COMPLETED');
  });

  it('Scenario 6: mid-task AgentRepo.update hot-swaps provider & model before turn 2 and records new model in LedgerRepo', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'HotSwapProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'HotSwap Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;
    expect(backend.provider).toBe('anthropic');
    expect(backend.model).toBe('claude-sonnet-4-20250514');

    const observedModels: Array<{ provider: string; model: string }> = [];
    let turnCount = 0;

    const registry = new ModelRegistry({
      customLanguageModelFactory: (liveAgent) => {
        observedModels.push({ provider: liveAgent.provider, model: liveAgent.model });
        return new MockLanguageModelV1({
          provider: `${liveAgent.provider}.hotswap`,
          modelId: liveAgent.model,
          doGenerate: async () => {
            turnCount += 1;
            if (turnCount === 1) {
              // Turn 1 writes a file, then hot-swap happens before Turn 2!
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                finishReason: 'tool-calls',
                usage: { promptTokens: 200, completionTokens: 40 },
                toolCalls: [
                  {
                    toolCallType: 'function',
                    toolCallId: 'hs-write',
                    toolName: 'write_file',
                    args: JSON.stringify({
                      path: 'hotswap.txt',
                      content: 'step 1\n',
                    }),
                  },
                ],
              };
            }
            return {
              rawCall: { rawPrompt: null, rawSettings: {} },
              finishReason: 'tool-calls',
              usage: { promptTokens: 150, completionTokens: 30 },
              toolCalls: [
                {
                  toolCallType: 'function',
                  toolCallId: 'hs-done',
                  toolName: 'complete_subtask',
                  args: JSON.stringify({
                    summary: 'Completed after hot-swap.',
                    testsPassed: true,
                    testOutputSummary: 'ok',
                  }),
                },
              ],
            };
          },
        });
      },
    });

    const llmGateway = new LlmGateway({
      agentRepo: repos.agents,
      ledgerRepo: repos.ledger,
      modelRegistry: registry,
    });
    const orchestrator = new OfficeOrchestrator({
      db,
      repos,
      llmGateway,
      embeddingService: new EmbeddingService(),
    });

    // Trigger mid-task hot-swap immediately after Turn 1 finishes write_file
    orchestrator.onEvent((ev) => {
      if (
        ev.type === 'tool_trace' &&
        ev.toolName === 'write_file' &&
        ev.status === 'completed'
      ) {
        repos.agents.update(backend.id, {
          provider: 'ollama',
          model: 'qwen2.5-coder:7b',
        });
      }
    });

    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend write hotswap.txt and complete',
    });
    const finalTask = await orchestrator.waitForTask(taskRun!.id);
    expect(finalTask.status).toBe('COMPLETED');

    expect(observedModels).toEqual([
      { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
      { provider: 'ollama', model: 'qwen2.5-coder:7b' },
    ]);

    const ledgerEntries = repos.ledger.listByTask(taskRun!.id);
    expect(ledgerEntries).toHaveLength(2);
    expect(ledgerEntries[0]?.provider).toBe('anthropic');
    expect(ledgerEntries[0]?.model).toBe('claude-sonnet-4-20250514');
    expect(ledgerEntries[1]?.provider).toBe('ollama');
    expect(ledgerEntries[1]?.model).toBe('qwen2.5-coder:7b');
    expect(ledgerEntries[1]?.costUsd).toBe(0);
  });

  it('Bonus: handles ManagerPlanner cycle detection and parallel MERGE_CONFLICT_RESOLUTION subtasks', { timeout: 25_000 }, async () => {
    const repoDir = await createTempRepo({ 'shared.txt': 'line 1\noriginal\nline 3\n' });
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'ConflictProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Conflict Thread' });
    repos.agents.seedDefaultAgents();

    let managerCall = 0;
    let backendWrote = false;
    let frontendWrote = false;
    let conflictResolved = false;

    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.roleKind === 'router') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 40, completionTokens: 15 },
          text: JSON.stringify({ route: 'ESCALATE_MANAGER', reason: 'Complex task' }),
        };
      }
      if (agent.roleKind === 'manager') {
        managerCall += 1;
        if (managerCall === 1) {
          // Cyclic plan should be rejected deterministically by ManagerPlanner
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'stop',
            usage: { promptTokens: 80, completionTokens: 40 },
            text: JSON.stringify({
              subtasks: [
                {
                  key: 'a',
                  assignedAgentSlug: '@backend',
                  title: 'Step A',
                  acceptanceCriteria: 'A',
                  dependsOnKeys: ['b'],
                },
                {
                  key: 'b',
                  assignedAgentSlug: '@frontend',
                  title: 'Step B',
                  acceptanceCriteria: 'B',
                  dependsOnKeys: ['a'],
                },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 100, completionTokens: 50 },
          text: JSON.stringify({
            subtasks: [
              {
                key: 'p1',
                assignedAgentSlug: '@backend',
                title: 'Edit shared line backend',
                acceptanceCriteria: 'Update shared.txt',
                dependsOnKeys: [],
              },
              {
                key: 'p2',
                assignedAgentSlug: '@frontend',
                title: 'Edit shared line frontend',
                acceptanceCriteria: 'Update shared.txt',
                dependsOnKeys: [],
              },
            ],
          }),
        };
      }

      if (agent.slug === '@backend') {
        if (!backendWrote) {
          backendWrote = true;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 90, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'be-edit',
                toolName: 'write_file',
                args: JSON.stringify({
                  path: 'shared.txt',
                  content: 'line 1\nbackend edit\nline 3\n',
                }),
              },
            ],
          };
        }
        if (!conflictResolved && frontendWrote) {
          // If assigned MERGE_CONFLICT_RESOLUTION, resolve shared.txt cleanly
          conflictResolved = true;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 110, completionTokens: 25 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'res-write',
                toolName: 'write_file',
                args: JSON.stringify({
                  path: 'shared.txt',
                  content: 'line 1\nbackend + frontend combined\nline 3\n',
                }),
              },
            ],
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 80, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: `be-done-${Math.random()}`,
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Updated shared.txt cleanly.',
                testsPassed: true,
                testOutputSummary: 'ok',
              }),
            },
          ],
        };
      }

      if (agent.slug === '@frontend') {
        if (!frontendWrote) {
          frontendWrote = true;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 90, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'fe-edit',
                toolName: 'write_file',
                args: JSON.stringify({
                  path: 'shared.txt',
                  content: 'line 1\nfrontend edit\nline 3\n',
                }),
              },
            ],
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 80, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'fe-done',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Frontend updated shared.txt.',
                testsPassed: true,
                testOutputSummary: 'ok',
              }),
            },
          ],
        };
      }

      throw new Error(`Unexpected agent ${agent.slug}`);
    });

    // 1. Direct ManagerPlanner cycle test
    const badTask = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Cyclic test',
      status: 'PLANNING',
      baseBranch: 'main',
    });
    await expect(
      orchestrator.getManagerPlanner().createPlan({
        project,
        threadId: thread.id,
        taskRun: badTask,
        userGoal: 'Cyclic test',
      }),
    ).rejects.toThrow(/cycle/i);
    expect(repos.tasks.listSubtasks(badTask.id)).toHaveLength(0);

    // 2. Parallel conflicting edits -> MERGE_CONFLICT_RESOLUTION subtask -> COMPLETED
    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev Parallel edits to shared.txt',
    });
    const completed = await orchestrator.waitForTask(taskRun!.id);
    expect(completed.status).toBe('COMPLETED');

    const subtasks = repos.tasks.listSubtasks(taskRun!.id);
    expect(subtasks.some((s) => s.title.includes('MERGE_CONFLICT_RESOLUTION'))).toBe(true);
    expect(subtasks.every((s) => s.status === 'COMPLETED')).toBe(true);
  });

  it('Bonus: handles report_blocker -> BLOCKED_ON_USER -> resumeFromUserInput while preserving worktree edits', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'BlockerProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Blocker Thread' });
    repos.agents.seedDefaultAgents();

    let step = 0;
    const { orchestrator } = makeOrchestratorHarness(db, async (agent, options) => {
      if (agent.slug !== '@backend') {
        throw new Error(`Unexpected agent ${agent.slug}`);
      }
      step += 1;
      if (step === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 80, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'blk-write',
              toolName: 'write_file',
              args: JSON.stringify({ path: 'draft.txt', content: 'draft-v1\n' }),
            },
          ],
        };
      }
      if (step === 2) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 80, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'blk-ask-user',
              toolName: 'report_blocker',
              args: JSON.stringify({
                reason: 'Ambiguous API port requirement',
                questionForUser: 'Should the server listen on port 4000 or 8080?',
              }),
            },
          ],
        };
      }
      // After resumeFromUserInput, verify prompt includes user's reply and complete
      const promptStr = JSON.stringify(options.prompt);
      expect(promptStr).toContain('Use port 4000');
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'tool-calls',
        usage: { promptTokens: 90, completionTokens: 20 },
        toolCalls: [
          {
            toolCallType: 'function',
            toolCallId: 'blk-done',
            toolName: 'complete_subtask',
            args: JSON.stringify({
              summary: 'Configured port 4000 and kept draft.txt.',
              testsPassed: true,
              testOutputSummary: 'ok',
            }),
          },
        ],
      };
    });

    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend configure server port',
    });
    const blocked = await orchestrator.waitForTask(taskRun!.id);
    expect(blocked.status).toBe('BLOCKED_ON_USER');
    expect(blocked.workingState.openBlockers).toContain(
      'Should the server listen on port 4000 or 8080?',
    );

    await orchestrator.resumeFromUserInput({
      taskRunId: taskRun!.id,
      userReply: 'Use port 4000',
    });

    const completed = await orchestrator.waitForTask(taskRun!.id);
    expect(completed.status).toBe('COMPLETED');
    const diff = await orchestrator.getTaskDiff(taskRun!.id);
    expect(diff.files.map((f) => f.path)).toContain('draft.txt');
  });

  it('Bonus: enforces DiscussionRoom maxDiscussionRounds & streaming external_mcp approval execution', { timeout: 25_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({
      name: 'McpStreamProj',
      rootPath: repoDir,
      defaultCbConfig: {
        mode: 'enabled',
        maxBudgetUsd: 5,
        maxTurns: 30,
        maxDiscussionRounds: 1,
        maxIdenticalFailures: 3,
      },
    });
    const thread = repos.threads.create({ projectId: project.id, title: 'MCP Stream Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;

    // Wire in-memory MCP server with external_approval tool
    const server = new McpServer({ name: 'deploy-mcp', version: '1.0.0' });
    const mcpCalls: string[] = [];
    server.tool(
      'publish_release',
      { tag: z.string() },
      async ({ tag }) => {
        mcpCalls.push(tag);
        return { content: [{ type: 'text', text: `Published ${tag}` }] };
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    const mcpHub = new McpHub({
      mcpRepo: repos.mcp,
      approvalRepo: repos.approvals,
      transportFactory: async () => clientTransport,
    });
    const mcpCfg = repos.mcp.create({
      projectId: project.id,
      name: 'deploy-mcp',
      transport: 'stdio',
      commandOrUrl: 'in-memory',
      toolPolicies: { publish_release: 'external_approval' },
      enabled: true,
    });
    repos.agents.update(backend.id, { mcpServerIds: [mcpCfg.id] });

    let streamTurnNum = 0;
    const events: WsServerEvent[] = [];
    const registry = new ModelRegistry({
      customLanguageModelFactory: (agent) =>
        new MockLanguageModelV1({
          provider: `${agent.provider}.stream`,
          modelId: agent.model,
          doGenerate: async () => ({
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'stop',
            usage: { promptTokens: 40, completionTokens: 10 },
            text: 'Use tag v1.2.3.',
          }),
          doStream: async () => {
            streamTurnNum += 1;
            if (streamTurnNum === 1) {
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-delta', textDelta: 'Calling MCP...' },
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'mcp-call-1',
                      toolName: 'mcp__deploy-mcp__publish_release',
                      args: JSON.stringify({ tag: 'v1.2.3' }),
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
            }
            if (streamTurnNum === 2) {
              // Ask @frontend once (round 1 <= maxDiscussionRounds 1), then ask again (round 2 trips CB!)
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'ask-1',
                      toolName: 'ask_agent',
                      args: JSON.stringify({
                        targetAgentSlug: '@frontend',
                        question: 'Confirm release notes ready?',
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
            if (streamTurnNum === 3) {
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallId: 'ask-2',
                      toolCallType: 'function',
                      toolName: 'ask_agent',
                      args: JSON.stringify({
                        targetAgentSlug: '@frontend',
                        question: 'Second question exceeds maxDiscussionRounds=1',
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
            return {
              rawCall: { rawPrompt: null, rawSettings: {} },
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'tool-call',
                    toolCallType: 'function',
                    toolCallId: 'mcp-done',
                    toolName: 'complete_subtask',
                    args: JSON.stringify({
                      summary: 'Release published and verified.',
                      testsPassed: true,
                      testOutputSummary: 'ok',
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
          },
        }),
    });

    const orchestrator = new OfficeOrchestrator({
      db,
      repos,
      llmGateway: new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      }),
      embeddingService: new EmbeddingService(),
      mcpHub,
      streaming: true,
    });
    orchestrator.onEvent((ev) => events.push(ev));

    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend publish release v1.2.3 via MCP',
    });

    // 1. Streaming ApprovalRequiredError suspends task BEFORE external MCP runs
    const paused = await orchestrator.waitForTask(taskRun!.id);
    expect(paused.status).toBe('APPROVAL_REQUIRED');
    expect(mcpCalls).toEqual([]);
    expect(events.some((e) => e.type === 'token_delta' && e.delta === 'Calling MCP...')).toBe(true);

    // 2. Approving executes the stored MCP tool call and resumes task
    const pending = repos.approvals.listPending(project.id);
    expect(pending[0]?.actionKind).toBe('external_mcp');
    await orchestrator.resumeAfterApproval({ approvalId: pending[0]!.id, approved: true });

    // 3. Exceeding maxDiscussionRounds=1 trips CIRCUIT_BROKEN
    const broken = await orchestrator.waitForTask(taskRun!.id);
    expect(mcpCalls).toEqual(['v1.2.3']);
    expect(broken.status).toBe('CIRCUIT_BROKEN');

    // 4. Raising maxDiscussionRounds un-trips and completes!
    await orchestrator.updateCircuitBreaker(taskRun!.id, { maxDiscussionRounds: 5 });
    const completed = await orchestrator.waitForTask(taskRun!.id);
    expect(completed.status).toBe('COMPLETED');

    await mcpHub.closeAll();
    await server.close();
  });

  it('Regression (Critical #1 & #2): PolicyGate blocks hard-DENY request_external_action and resumeAfterApproval never strands APPROVAL_REQUIRED on conflict or failed command', { timeout: 25_000 }, async () => {
    const repoDir = await createTempRepo({ 'shared.txt': 'line 1\nbase\nline 3\n' });
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'HardeningProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Hardening Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;
    repos.agents.update(backend.id, {
      builtinTools: [...backend.builtinTools, 'request_external_action'],
    });

    let backendTurn = 0;
    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.slug !== '@backend') {
        throw new Error(`Unexpected agent ${agent.slug}`);
      }
      backendTurn += 1;
      if (backendTurn === 1) {
        // Attempt to sneak a hard-DENY command via request_external_action -> PolicyDeniedError
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 70, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'deny-ext',
              toolName: 'request_external_action',
              args: JSON.stringify({
                actionKind: 'destructive_cmd',
                summary: 'Wipe system root',
                commandOrPayload: 'rm -rf /',
              }),
            },
          ],
        };
      }
      if (backendTurn === 2) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 70, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'write-shared',
              toolName: 'write_file',
              args: JSON.stringify({ path: 'shared.txt', content: 'line 1\ntask edit\nline 3\n' }),
            },
          ],
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'tool-calls',
        usage: { promptTokens: 70, completionTokens: 20 },
        toolCalls: [
          {
            toolCallType: 'function',
            toolCallId: 'done-shared',
            toolName: 'complete_subtask',
            args: JSON.stringify({
              summary: 'Edited shared.txt',
              testsPassed: true,
              testOutputSummary: 'ok',
            }),
          },
        ],
      };
    });

    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend update shared.txt',
    });

    // PolicyDeniedError from request_external_action was caught & recovered, never queuing an approval for rm -rf /
    const afterWork = await orchestrator.waitForTask(taskRun!.id);
    expect(afterWork.status).toBe('COMPLETED');
    expect(repos.approvals.listByTask(taskRun!.id)).toHaveLength(0);

    // 1b. Manually inserted hard-DENY approval must reject PolicyDeniedError on resumeAfterApproval and NOT strand APPROVAL_REQUIRED
    const smuggledApproval = repos.approvals.create({
      taskRunId: taskRun!.id,
      agentId: backend.id,
      actionKind: 'destructive_cmd',
      payload: { command: 'rm -rf /' },
    });
    repos.tasks.updateTaskStatus(taskRun!.id, 'APPROVAL_REQUIRED');
    await expect(
      orchestrator.resumeAfterApproval({ approvalId: smuggledApproval.id, approved: true }),
    ).rejects.toThrow(/Policy denied|forbidden/i);
    expect(repos.tasks.getTask(taskRun!.id)?.status).not.toBe('APPROVAL_REQUIRED');
    expect(repos.approvals.getById(smuggledApproval.id)?.status).toBe('REJECTED');

    // 2. Post-completion approved command exiting non-zero must mark FAILED (not COMPLETED)
    const failingCmdApproval = repos.approvals.create({
      taskRunId: taskRun!.id,
      agentId: backend.id,
      actionKind: 'deploy',
      payload: { command: 'node -e "process.exit(2)"' },
    });
    repos.tasks.updateTaskStatus(taskRun!.id, 'APPROVAL_REQUIRED');
    await orchestrator.resumeAfterApproval({ approvalId: failingCmdApproval.id, approved: true });
    const afterCmdFail = await orchestrator.waitForTask(taskRun!.id);
    expect(afterCmdFail.status).toBe('FAILED');

    // 3. Approved git_merge hitting conflict on main must NOT strand APPROVAL_REQUIRED
    writeFileSync(join(repoDir, 'shared.txt'), 'line 1\nmain diverged\nline 3\n', 'utf8');
    await git(repoDir, 'add', 'shared.txt');
    await git(repoDir, 'commit', '-m', 'main diverges');

    const conflictMergeApproval = repos.approvals.create({
      taskRunId: taskRun!.id,
      agentId: backend.id,
      actionKind: 'git_merge',
      payload: { targetBranch: 'main', sourceBranch: afterWork.taskBranch },
    });
    repos.tasks.updateTaskStatus(taskRun!.id, 'APPROVAL_REQUIRED');
    const resolvedConflict = await orchestrator.resumeAfterApproval({
      approvalId: conflictMergeApproval.id,
      approved: true,
    });
    expect(resolvedConflict.status).toBe('REJECTED');
    const afterConflict = await orchestrator.waitForTask(taskRun!.id);
    expect(afterConflict.status).not.toBe('APPROVAL_REQUIRED');
    expect(
      repos.tasks
        .listSubtasks(taskRun!.id)
        .some((s) => s.title.includes('MERGE_CONFLICT_RESOLUTION')),
    ).toBe(true);
  });

  it('Regression (Critical #3 & Important #1, #2, #4, #5): parallel ledger accounting, approval guard, env_access allowlist, discussion approval events, router exclusion, and crash isolation', { timeout: 25_000 }, async () => {
    const repoDir = await createTempRepo({ '.env': 'API_SECRET=supersecret\n' });
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'ParallelHardProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Parallel Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;
    const frontend = agents.find((a) => a.slug === '@frontend')!;

    let backendStep = 0;
    let frontendStep = 0;
    const events: WsServerEvent[] = [];

    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.roleKind === 'router') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 30, completionTokens: 10 },
          text: JSON.stringify({ route: 'ESCALATE_MANAGER', reason: 'Plan parallel subtasks' }),
        };
      }
      if (agent.roleKind === 'manager') {
        // Assign one subtask to @router (must be excluded and fallback to specialist!)
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 80, completionTokens: 30 },
          text: JSON.stringify({
            subtasks: [
              {
                key: 's1',
                assignedAgentSlug: '@router',
                title: 'Read env config',
                acceptanceCriteria: 'Read .env after user approval',
                dependsOnKeys: [],
              },
              {
                key: 's2',
                assignedAgentSlug: '@frontend',
                title: 'Consult and complete',
                acceptanceCriteria: 'Consult backend then complete',
                dependsOnKeys: [],
              },
            ],
          }),
        };
      }
      if (agent.id === backend.id) {
        backendStep += 1;
        // First call: try reading .env -> triggers env_access ApprovalRequiredError
        if (backendStep === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 100, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'be-env-1',
                toolName: 'read_file',
                args: JSON.stringify({ path: '.env' }),
              },
            ],
          };
        }
        if (backendStep === 2) {
          // After env_access approved, read_file('.env') succeeds!
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 100, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'be-env-2',
                toolName: 'read_file',
                args: JSON.stringify({ path: '.env' }),
              },
            ],
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 90, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'be-env-done',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Read .env cleanly after approval.',
                testsPassed: true,
                testOutputSummary: 'ok',
              }),
            },
          ],
        };
      }
      if (agent.id === frontend.id) {
        frontendStep += 1;
        if (frontendStep === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 60, completionTokens: 15 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'fe-ask-qa',
                toolName: 'ask_agent',
                args: JSON.stringify({
                  targetAgentSlug: '@qa',
                  question: 'Please check .env inside worktree',
                }),
              },
            ],
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 60, completionTokens: 15 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'fe-done-2',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Frontend done.',
                testsPassed: true,
                testOutputSummary: 'ok',
              }),
            },
          ],
        };
      }
      if (agent.slug === '@qa') {
        // Inside DiscussionRoom, @qa attempts read_file('.env') -> must emit approval_created!
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 50, completionTokens: 15 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'qa-env',
              toolName: 'read_file',
              args: JSON.stringify({ path: '.env' }),
            },
          ],
        };
      }
      throw new Error(`Unexpected agent ${agent.slug}`);
    });

    orchestrator.onEvent((ev) => events.push(ev));

    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev Parallel task with env_access and @router fallback',
    });

    const paused = await orchestrator.waitForTask(taskRun!.id);
    expect(paused.status).toBe('APPROVAL_REQUIRED');

    // Important #5: neither subtask was assigned to @router
    const routerAgent = agents.find((a) => a.roleKind === 'router')!;
    const plannedSubtasks = repos.tasks.listSubtasks(taskRun!.id);
    expect(plannedSubtasks.every((s) => s.assignedAgentId !== routerAgent.id)).toBe(true);

    // Important #4: approval_created emitted even if DiscussionRoom triggered it
    const approvalCreatedEvents = events.filter((e) => e.type === 'approval_created');
    expect(approvalCreatedEvents.length).toBeGreaterThanOrEqual(1);

    // Approve pending env_access approval(s) and confirm task completes WITHOUT infinitely re-prompting env_access!
    const pendingList = repos.approvals.listPending(project.id);
    expect(pendingList.length).toBeGreaterThanOrEqual(1);
    for (const appr of pendingList) {
      const stillPending = repos.approvals.getById(appr.id);
      if (stillPending?.status === 'PENDING') {
        await orchestrator.resumeAfterApproval({ approvalId: appr.id, approved: true });
      }
    }

    const completed = await orchestrator.waitForTask(taskRun!.id);
    expect(completed.status).toBe('COMPLETED');

    // Critical #3: TaskRun.spentUsd must EXACTLY match sum of LedgerRepo entries, with ZERO duplicate cost_updated events!
    const ledgerEntries = repos.ledger.listByTask(taskRun!.id);
    const expectedSum = ledgerEntries.reduce((acc, e) => acc + e.costUsd, 0);
    expect(completed.spentUsd).toBeCloseTo(expectedSum, 10);

    const costEventsForTask = events.filter(
      (e): e is Extract<WsServerEvent, { type: 'cost_updated' }> =>
        e.type === 'cost_updated' && e.taskRunId === taskRun!.id,
    );
    const emittedEntryIds = costEventsForTask.map((e) => e.entry.id);
    expect(new Set(emittedEntryIds).size).toBe(emittedEntryIds.length);
    expect(emittedEntryIds.length).toBe(ledgerEntries.length);

    // Minor: CrashRecoveryService isolates a missing/deleted project directory so healthy projects still recover
    const missingDir = join(tmpdir(), `myaioffice-missing-${Date.now()}`);
    const brokenProj = repos.projects.create({ name: 'MissingProj', rootPath: missingDir });
    const brokenThread = repos.threads.create({ projectId: brokenProj.id, title: 'Missing' });
    const brokenTask = repos.tasks.createTask({
      projectId: brokenProj.id,
      threadId: brokenThread.id,
      goal: 'Broken repo',
      status: 'RUNNING',
      baseBranch: 'main',
    });
    const healthyTask = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Healthy recovery',
      status: 'RUNNING',
      baseBranch: 'main',
    });
    repos.tasks.createSubtask({
      taskRunId: healthyTask.id,
      assignedAgentId: backend.id,
      title: 'Healthy sub',
      acceptanceCriteria: 'Complete cleanly',
      status: 'RUNNING',
    });

    const recovered = await orchestrator.recoverOnStartup();
    expect(repos.tasks.getTask(brokenTask.id)?.status).toBe('FAILED');
    expect(recovered.map((t) => t.id)).toContain(healthyTask.id);
    expect((await orchestrator.waitForTask(healthyTask.id)).status).toBe('COMPLETED');
  });

  it('Regression (Important #6 & Minor): multi-hop conflict chain completion, forward-slash error signatures, and git rename diff parsing', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo({ 'old-name.txt': 'hello\nworld\n' });
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'ChainDiffProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Chain Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;

    // Minor: CircuitBreaker forward-slash Windows path normalization
    const cb = new CircuitBreaker({ taskRepo: repos.tasks });
    expect(
      cb.normalizeErrorSignature('Error at C:/Users/dev/worktree/src/a.ts:14:9 boom'),
    ).toBe(
      cb.normalizeErrorSignature('Error at file:///D:/other/src/a.ts:99:1 boom'),
    );

    // Important #6: Multi-hop conflict resolution chain (subOrig <- subHop1 <- subHop2)
    const chainTask = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Multi-hop conflict resolution',
      status: 'RUNNING',
      baseBranch: 'main',
    });
    const subOrig = repos.tasks.createSubtask({
      taskRunId: chainTask.id,
      assignedAgentId: backend.id,
      title: 'Original conflicting task',
      acceptanceCriteria: 'Orig',
      status: 'BLOCKED',
    });
    const subHop1 = repos.tasks.createSubtask({
      taskRunId: chainTask.id,
      assignedAgentId: backend.id,
      title: 'MERGE_CONFLICT_RESOLUTION: hop 1',
      acceptanceCriteria: 'Hop 1',
      status: 'BLOCKED',
    });
    const subHop2 = repos.tasks.createSubtask({
      taskRunId: chainTask.id,
      assignedAgentId: backend.id,
      title: 'MERGE_CONFLICT_RESOLUTION: hop 2',
      acceptanceCriteria: 'Hop 2',
      status: 'READY',
    });
    repos.tasks.updateTaskProgress(chainTask.id, {
      workingState: {
        conflictResolutions: {
          [subHop1.id]: subOrig.id,
          [subHop2.id]: subHop1.id,
        },
      },
    });

    let turn = 0;
    const { orchestrator } = makeOrchestratorHarness(db, async () => {
      turn += 1;
      if (turn === 1) {
        // Rename old-name.txt -> new-name.txt in worktree to also verify getTaskDiff rename parsing!
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 70, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'ren-cmd',
              toolName: 'run_command',
              args: JSON.stringify({ command: 'git mv old-name.txt new-name.txt' }),
            },
          ],
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'tool-calls',
        usage: { promptTokens: 70, completionTokens: 20 },
        toolCalls: [
          {
            toolCallType: 'function',
            toolCallId: 'chain-done',
            toolName: 'complete_subtask',
            args: JSON.stringify({
              summary: 'Resolved nested conflict and renamed file.',
              testsPassed: true,
              testOutputSummary: 'ok',
            }),
          },
        ],
      };
    });

    const settled = await orchestrator.getScheduler().runTask(chainTask.id);
    expect(settled.status).toBe('COMPLETED');
    expect(repos.tasks.getSubtask(subHop2.id)?.status).toBe('COMPLETED');
    expect(repos.tasks.getSubtask(subHop1.id)?.status).toBe('COMPLETED');
    expect(repos.tasks.getSubtask(subOrig.id)?.status).toBe('COMPLETED');

    const diff = await orchestrator.getTaskDiff(chainTask.id);
    expect(diff.files.some((f) => f.path === 'new-name.txt' && f.status === 'renamed')).toBe(true);
  });

  it('Regression (5C #1): handleUserMessage automatically resumes a BLOCKED_ON_USER task in the same thread and respects /cancel override', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'BlockedChatProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Blocked Chat Thread' });
    repos.agents.seedDefaultAgents();

    let routerCalls = 0;
    let backendTurn = 0;
    let sawUserReplyInPrompt = false;

    const { orchestrator } = makeOrchestratorHarness(db, async (agent, options) => {
      if (agent.roleKind === 'router') {
        routerCalls += 1;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 40, completionTokens: 15 },
          text: JSON.stringify({
            route: 'DIRECT_REPLY',
            directReply: 'Override acknowledged.',
            reason: 'Explicit /cancel override',
          }),
        };
      }
      if (agent.slug === '@backend') {
        backendTurn += 1;
        if (backendTurn === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 80, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'blk-1',
                toolName: 'report_blocker',
                args: JSON.stringify({
                  reason: 'Need database choice',
                  questionForUser: 'Should we use PostgreSQL or SQLite?',
                }),
              },
            ],
          };
        }
        const promptText = JSON.stringify(options.prompt);
        if (promptText.includes('Use SQLite with WAL mode')) {
          sawUserReplyInPrompt = true;
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 90, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'blk-done',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Configured SQLite WAL mode as requested.',
                testsPassed: true,
                testOutputSummary: 'ok',
              }),
            },
          ],
        };
      }
      throw new Error(`Unexpected agent ${agent.slug}`);
    });

    const initial = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend configure storage',
    });
    const blocked = await orchestrator.waitForTask(initial.taskRun!.id);
    expect(blocked.status).toBe('BLOCKED_ON_USER');
    expect(routerCalls).toBe(0);

    // Chat reply in the same thread must automatically resume BLOCKED_ON_USER without invoking RouterService
    const resumed = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: 'Use SQLite with WAL mode',
    });
    expect(resumed.taskRun?.id).toBe(blocked.id);
    expect(resumed.taskRun?.status).toBe('RUNNING');
    expect(resumed.userMessage.content).toBe('Use SQLite with WAL mode');
    expect(routerCalls).toBe(0);

    // Ensure no duplicate user message was persisted
    const userMsgs = repos.messages
      .listByThread(thread.id, { visibility: 'main_chat' })
      .filter((m) => m.senderType === 'user' && m.content === 'Use SQLite with WAL mode');
    expect(userMsgs).toHaveLength(1);

    const completed = await orchestrator.waitForTask(blocked.id);
    expect(completed.status).toBe('COMPLETED');
    expect(sawUserReplyInPrompt).toBe(true);

    // Explicit /cancel override must bypass resuming a different BLOCKED_ON_USER task and hit RouterService
    const blockedAgain = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Second blocked task',
      status: 'BLOCKED_ON_USER',
      baseBranch: 'main',
    });
    const overrideRes = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/cancel start fresh instead',
    });
    expect(routerCalls).toBe(1);
    expect(overrideRes.directReplyMessage?.content).toBe('Override acknowledged.');
    expect(repos.tasks.getTask(blockedAgain.id)?.status).toBe('BLOCKED_ON_USER');
  });

  it('Regression (5B #2 & #5 & #6): concurrent double resumeAfterApproval never double-executes side effects, parallel approvals hold APPROVAL_REQUIRED until last resolves, and mixed git_merge payload is rejected', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'ConcurrentApprovalProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Approval Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;

    const { orchestrator } = makeOrchestratorHarness(db, async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'tool-calls',
      usage: { promptTokens: 50, completionTokens: 15 },
      toolCalls: [
        {
          toolCallType: 'function',
          toolCallId: 'sub-done',
          toolName: 'complete_subtask',
          args: JSON.stringify({
            summary: 'Subtask done.',
            testsPassed: true,
            testOutputSummary: 'ok',
          }),
        },
      ],
    }));

    const taskRun = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Concurrent approval safety',
      status: 'APPROVAL_REQUIRED',
      baseBranch: 'main',
    });
    const sub1 = repos.tasks.createSubtask({
      taskRunId: taskRun.id,
      assignedAgentId: backend.id,
      title: 'Subtask 1',
      acceptanceCriteria: 'Done',
      status: 'READY',
    });
    const sub2 = repos.tasks.createSubtask({
      taskRunId: taskRun.id,
      assignedAgentId: backend.id,
      title: 'Subtask 2',
      acceptanceCriteria: 'Done',
      status: 'READY',
    });

    // Side effect writes a counter line to marker.txt; concurrent double calls must run it ONCE.
    const markerPath = join(repoDir, 'marker.txt');
    const approval1 = repos.approvals.create({
      taskRunId: taskRun.id,
      subtaskId: sub1.id,
      agentId: backend.id,
      actionKind: 'deploy',
      payload: {
        command: `node -e "require('node:fs').appendFileSync('marker.txt', '1\\n')"`,
      },
    });
    const approval2 = repos.approvals.create({
      taskRunId: taskRun.id,
      subtaskId: sub2.id,
      agentId: backend.id,
      actionKind: 'deploy',
      payload: {
        command: `node -e "require('node:fs').appendFileSync('marker.txt', '2\\n')"`,
      },
    });

    const [firstCall, secondCall] = await Promise.allSettled([
      orchestrator.resumeAfterApproval({ approvalId: approval1.id, approved: true }),
      orchestrator.resumeAfterApproval({ approvalId: approval1.id, approved: true }),
    ]);

    expect(firstCall.status === 'fulfilled' || secondCall.status === 'fulfilled').toBe(true);
    expect(firstCall.status === 'rejected' || secondCall.status === 'rejected').toBe(true);
    expect(readFileSync(markerPath, 'utf8').trim().split(/\r?\n/)).toEqual(['1']);

    // 5B #5: approval2 is still PENDING, so TaskRun must remain APPROVAL_REQUIRED!
    expect(repos.tasks.getTask(taskRun.id)?.status).toBe('APPROVAL_REQUIRED');

    // Resolving approval2 transitions TaskRun to RUNNING and finishes both subtasks cleanly
    await orchestrator.resumeAfterApproval({ approvalId: approval2.id, approved: true });
    const completed = await orchestrator.waitForTask(taskRun.id);
    expect(completed.status).toBe('COMPLETED');

    // 5B #2 (Terminal guard): resolving an approval on an already COMPLETED task must reject cleanly
    const staleApproval = repos.approvals.create({
      taskRunId: taskRun.id,
      agentId: backend.id,
      actionKind: 'deploy',
      payload: { command: 'node -e "console.log(1)"' },
    });
    await expect(
      orchestrator.resumeAfterApproval({ approvalId: staleApproval.id, approved: true }),
    ).rejects.toThrow(/already COMPLETED/i);

    // 5B #6: git_merge payload mixing conflicting command and targetBranch is rejected cleanly
    const mixedTask = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Mixed merge payload',
      status: 'APPROVAL_REQUIRED',
      baseBranch: 'main',
    });
    const mixedApproval = repos.approvals.create({
      taskRunId: mixedTask.id,
      agentId: backend.id,
      actionKind: 'git_merge',
      payload: { targetBranch: 'main', command: 'git merge other-branch' },
    });
    await orchestrator.resumeAfterApproval({ approvalId: mixedApproval.id, approved: true });
    const mixedAfter = repos.tasks.getTask(mixedTask.id)!;
    expect(mixedAfter.status).toBe('FAILED');
    expect(mixedAfter.workingState.lastApprovedActionSummary).toMatch(/cannot mix/i);
  });

  it('Regression (5B #3 & #2): OfficeOrchestrator.shutdown() drains active runs before DB close and lazy TaskLedgerTracker never double-counts across restarts', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'ShutdownLedgerProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Shutdown Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;

    // 1. Simulate a task paused in APPROVAL_REQUIRED with a pre-existing ledger entry before restart
    const pausedTask = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Paused across restart',
      status: 'APPROVAL_REQUIRED',
      baseBranch: 'main',
      spentUsd: 0.25,
      turnCount: 1,
    });
    const subPaused = repos.tasks.createSubtask({
      taskRunId: pausedTask.id,
      assignedAgentId: backend.id,
      title: 'Continue after restart',
      acceptanceCriteria: 'Finish cleanly',
      status: 'READY',
    });
    repos.ledger.record({
      projectId: project.id,
      taskRunId: pausedTask.id,
      agentId: backend.id,
      provider: backend.provider,
      model: backend.model,
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 200,
      costUsd: 0.25,
      latencyMs: 50,
    });
    const pendingAppr = repos.approvals.create({
      taskRunId: pausedTask.id,
      subtaskId: subPaused.id,
      agentId: backend.id,
      actionKind: 'env_access',
      payload: { args: { path: '.env' } },
    });

    // Fresh orchestrator instance (simulates daemon restart; CrashRecoveryService does NOT see APPROVAL_REQUIRED)
    const { orchestrator: restartedOrch } = makeOrchestratorHarness(db, async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'tool-calls',
      usage: { promptTokens: 100, completionTokens: 20 },
      toolCalls: [
        {
          toolCallType: 'function',
          toolCallId: 'post-restart-done',
          toolName: 'complete_subtask',
          args: JSON.stringify({
            summary: 'Finished after restart',
            testsPassed: true,
            testOutputSummary: 'ok',
          }),
        },
      ],
    }));

    await restartedOrch.resumeAfterApproval({ approvalId: pendingAppr.id, approved: true });
    const finishedPaused = await restartedOrch.waitForTask(pausedTask.id);
    expect(finishedPaused.status).toBe('COMPLETED');
    const allEntries = repos.ledger.listByTask(pausedTask.id);
    expect(allEntries).toHaveLength(2);
    const totalLedgerCost = allEntries.reduce((sum, e) => sum + e.costUsd, 0);
    expect(finishedPaused.spentUsd).toBeCloseTo(totalLedgerCost, 10);
    expect(finishedPaused.turnCount).toBe(2);

    // 2. Test OfficeOrchestrator.shutdown() draining an active slow run cleanly
    let slowTurnStartedResolve: (() => void) | null = null;
    const slowTurnStarted = new Promise<void>((r) => {
      slowTurnStartedResolve = r;
    });
    let turnCount = 0;

    const { orchestrator: shutdownOrch } = makeOrchestratorHarness(db, async () => {
      turnCount += 1;
      slowTurnStartedResolve?.();
      // Deliberately ignore abortSignal for 80ms to verify shutdown() awaits active run completion
      await new Promise((r) => setTimeout(r, 80));
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'tool-calls',
        usage: { promptTokens: 50, completionTokens: 15 },
        toolCalls: [
          {
            toolCallType: 'function',
            toolCallId: `slow-write-${turnCount}`,
            toolName: 'list_dir',
            args: JSON.stringify({ path: '.' }),
          },
        ],
      };
    });

    const slowRes = await shutdownOrch.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend run slow loop',
    });
    await slowTurnStarted;

    // Trigger shutdown while Turn 1 is still in-flight; must wait for Turn 1 to finish and NOT start Turn 2 or mark FAILED
    await shutdownOrch.shutdown();
    expect(turnCount).toBe(1);
    expect(repos.tasks.getTask(slowRes.taskRun!.id)?.status).toBe('RUNNING');
  });

  it('Regression (5C #1 & #3): turnHistory is trimmed preserving tool-call/result pairs on mid-task hot-swap to small maxContextTokens, and cli_agent autonomous_subprocess router/manager run safely as hybrid', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo({ 'big.txt': 'X'.repeat(2400) });
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'BudgetAndCliProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Budget Thread' });
    const agents = repos.agents.seedDefaultAgents();
    const backend = agents.find((a) => a.slug === '@backend')!;

    // Part A: Hot-swap maxContextTokens down to 350 after Turn 1 produces a large tool output
    let backendTurn = 0;
    const observedTurn2PromptSizes: number[] = [];
    let turn2HadOrphanToolMessage = false;

    const { orchestrator: budgetOrch } = makeOrchestratorHarness(db, async (agent, options) => {
      if (agent.id === backend.id) {
        backendTurn += 1;
        if (backendTurn === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 100, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'read-big',
                toolName: 'read_file',
                args: JSON.stringify({ path: 'big.txt' }),
              },
            ],
          };
        }
        if (backendTurn === 2) {
          // Shrink backend's maxContextTokens BEFORE Turn 2? Wait: Turn 2 is running now, so shrink before Turn 2 by doing it at end of Turn 1!
          // We verify options.prompt sent to Turn 2 is strictly <= agent.maxContextTokens and never starts chat with orphan tool role
          let totalEstTokens = 0;
          for (const msg of options.prompt) {
            totalEstTokens += 4 + estimateTokens(JSON.stringify(msg.content));
          }
          observedTurn2PromptSizes.push(totalEstTokens);
          const nonSystem = options.prompt.filter((m) => m.role !== 'system');
          if (nonSystem[0]?.role === 'tool') {
            turn2HadOrphanToolMessage = true;
          }
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 80, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'done-small',
                toolName: 'complete_subtask',
                args: JSON.stringify({
                  summary: 'Completed after small context budget trim',
                  testsPassed: true,
                  testOutputSummary: 'ok',
                }),
              },
            ],
          };
        }
      }
      throw new Error(`Unexpected agent ${agent.slug}`);
    });

    // Shrink backend maxContextTokens right when Turn 1's tool_trace completes (before Turn 2 begins!)
    budgetOrch.onEvent((ev) => {
      if (ev.type === 'tool_trace' && ev.toolName === 'read_file' && ev.status === 'completed') {
        repos.agents.update(backend.id, { maxContextTokens: 350 });
      }
    });

    const budgetRun = await budgetOrch.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend read big.txt and finish',
    });
    const budgetDone = await budgetOrch.waitForTask(budgetRun.taskRun!.id);
    expect(budgetDone.status).toBe('COMPLETED');
    expect(observedTurn2PromptSizes).toHaveLength(1);
    expect(observedTurn2PromptSizes[0]!).toBeLessThanOrEqual(350);
    expect(turn2HadOrphanToolMessage).toBe(false);

    // Part B: router and manager configured with cli_agent + autonomous_subprocess must run safely as hybrid without crashing
    const cliCalls: CliProcessCall[] = [];
    const cliRunner = new CliAgentRunner({
      processRunner: async (call): Promise<CliProcessOutput> => {
        cliCalls.push(call);
        if (cliCalls.length === 1) {
          // Router call
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              session_id: 'cli-router-1',
              result: JSON.stringify({
                route: 'ESCALATE_MANAGER',
                reason: 'Needs manager plan',
              }),
              usage: { input_tokens: 40, output_tokens: 15 },
            }),
          };
        }
        // Manager call
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            session_id: 'cli-manager-1',
            result: JSON.stringify({
              subtasks: [
                {
                  key: 's1',
                  assignedAgentSlug: '@backend',
                  title: 'Execute planned task',
                  acceptanceCriteria: 'Complete cleanly',
                  dependsOnKeys: [],
                },
              ],
            }),
            usage: { input_tokens: 60, output_tokens: 25 },
          }),
        };
      },
    });

    const cliDb = makeDb();
    const cliProj = cliDb.repos.projects.create({ name: 'CliAutoRouterMgr', rootPath: repoDir });
    const cliThread = cliDb.repos.threads.create({ projectId: cliProj.id, title: 'CLI Planning' });
    const cliAgents = cliDb.repos.agents.seedDefaultAgents();
    const cliRouter = cliAgents.find((a) => a.roleKind === 'router')!;
    const cliManager = cliAgents.find((a) => a.roleKind === 'manager')!;

    cliDb.repos.agents.update(cliRouter.id, {
      provider: 'cli_agent',
      model: 'claude-sonnet-4-5',
      maxContextTokens: 320,
      cliConfig: {
        backend: 'claude',
        executionMode: 'autonomous_subprocess',
        extraArgs: [],
        reuseSession: false,
      },
    });
    cliDb.repos.agents.update(cliManager.id, {
      provider: 'cli_agent',
      model: 'claude-sonnet-4-5',
      maxContextTokens: 450,
      cliConfig: {
        backend: 'claude',
        executionMode: 'autonomous_subprocess',
        extraArgs: [],
        reuseSession: false,
      },
    });

    const mixedRegistry = new ModelRegistry({
      cliAgentRunner: cliRunner,
      customLanguageModelFactory: (agent, runtimeCtx) => {
        if (agent.provider === 'cli_agent') {
          return new ModelRegistry({ cliAgentRunner: cliRunner }).resolveLanguageModel(
            agent,
            runtimeCtx,
          );
        }
        return new MockLanguageModelV1({
          provider: `${agent.provider}.mock`,
          modelId: agent.model,
          doGenerate: async () => ({
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 70, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'cli-sub-done',
                toolName: 'complete_subtask',
                args: JSON.stringify({
                  summary: 'Planned by autonomous_subprocess CLI manager safely.',
                  testsPassed: true,
                  testOutputSummary: 'ok',
                }),
              },
            ],
          }),
        });
      },
    });

    const cliOrch = new OfficeOrchestrator({
      db: cliDb.db,
      repos: cliDb.repos,
      llmGateway: new LlmGateway({
        agentRepo: cliDb.repos.agents,
        ledgerRepo: cliDb.repos.ledger,
        modelRegistry: mixedRegistry,
      }),
      embeddingService: new EmbeddingService(),
    });

    const cliRes = await cliOrch.handleUserMessage({
      projectId: cliProj.id,
      threadId: cliThread.id,
      content: 'Plan and implement a multi-step feature',
    });
    const cliDone = await cliOrch.waitForTask(cliRes.taskRun!.id);
    expect(cliDone.status).toBe('COMPLETED');
    expect(cliCalls).toHaveLength(2);
    // Both router & manager must have run with --permission-mode plan (hybrid), NEVER --dangerously-skip-permissions!
    expect(cliCalls[0]!.args).toContain('plan');
    expect(cliCalls[0]!.args).not.toContain('--dangerously-skip-permissions');
    expect(cliCalls[1]!.args).toContain('plan');
    expect(cliCalls[1]!.args).not.toContain('--dangerously-skip-permissions');
    // Persisted DB profiles remain untouched
    expect(cliDb.repos.agents.getById(cliRouter.id)?.cliConfig?.executionMode).toBe(
      'autonomous_subprocess',
    );
    expect(cliDb.repos.agents.getById(cliManager.id)?.cliConfig?.executionMode).toBe(
      'autonomous_subprocess',
    );
  });

  it('Direct workspace mode: runs sequential DAG, enforces PolicyGate containment, returns empty getTaskDiff, recovers crashes, and never strands failed ensureTaskBranch tasks on plain non-git folders', { timeout: 30_000 }, async () => {
    const parentDir = mkdtempSync(join(tmpdir(), 'myaioffice-nongit-orch-'));
    tempDirs.push(parentDir);
    const plainDir = join(parentDir, 'workspace');
    mkdirSync(plainDir, { recursive: true });
    writeFileSync(join(plainDir, 'README.md'), '# Non-Git Folder\n', 'utf8');

    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'PlainFolderProj', rootPath: plainDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Direct Mode' });
    repos.agents.seedDefaultAgents();

    let backendTurn = 0;
    let frontendTurn = 0;
    let activeWorkers = 0;
    let maxObservedConcurrency = 0;
    const events: WsServerEvent[] = [];

    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.roleKind === 'router') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 40, completionTokens: 15 },
          text: JSON.stringify({
            route: 'ESCALATE_MANAGER',
            reason: 'Two independent subtasks to verify sequential execution',
          }),
        };
      }

      if (agent.roleKind === 'manager') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 80, completionTokens: 40 },
          text: JSON.stringify({
            subtasks: [
              {
                key: 's1',
                assignedAgentSlug: '@backend',
                title: 'Backend work',
                acceptanceCriteria: 'Write hello.txt safely inside workspace',
                dependsOnKeys: [],
              },
              {
                key: 's2',
                assignedAgentSlug: '@frontend',
                title: 'Frontend work',
                acceptanceCriteria: 'Write ui.txt safely inside workspace',
                dependsOnKeys: [],
              },
            ],
          }),
        };
      }

      if (agent.slug === '@backend') {
        backendTurn += 1;
        if (backendTurn === 1) {
          activeWorkers += 1;
          maxObservedConcurrency = Math.max(maxObservedConcurrency, activeWorkers);
          await new Promise((r) => setTimeout(r, 30));
          // Attempt path escape first -> PolicyGate must deny it
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 70, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'be-escape',
                toolName: 'write_file',
                args: JSON.stringify({ path: '../outside-escape.txt', content: 'nope' }),
              },
            ],
          };
        }
        if (backendTurn === 2) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 70, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'be-write',
                toolName: 'write_file',
                args: JSON.stringify({ path: 'hello.txt', content: 'hello direct workspace\n' }),
              },
            ],
          };
        }
        activeWorkers -= 1;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 60, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'be-done',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Wrote hello.txt',
                testsPassed: true,
                testOutputSummary: 'ok',
              }),
            },
          ],
        };
      }

      if (agent.slug === '@frontend') {
        frontendTurn += 1;
        if (frontendTurn === 1) {
          activeWorkers += 1;
          maxObservedConcurrency = Math.max(maxObservedConcurrency, activeWorkers);
          await new Promise((r) => setTimeout(r, 30));
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'tool-calls',
            usage: { promptTokens: 70, completionTokens: 20 },
            toolCalls: [
              {
                toolCallType: 'function',
                toolCallId: 'fe-write',
                toolName: 'write_file',
                args: JSON.stringify({ path: 'ui.txt', content: 'ui direct workspace\n' }),
              },
            ],
          };
        }
        activeWorkers -= 1;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'tool-calls',
          usage: { promptTokens: 60, completionTokens: 20 },
          toolCalls: [
            {
              toolCallType: 'function',
              toolCallId: 'fe-done',
              toolName: 'complete_subtask',
              args: JSON.stringify({
                summary: 'Wrote ui.txt',
                testsPassed: true,
                testOutputSummary: 'ok',
              }),
            },
          ],
        };
      }

      throw new Error(`Unexpected agent ${agent.slug}`);
    });

    orchestrator.onEvent((ev) => events.push(ev));

    const { taskRun } = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev Create hello.txt and ui.txt in parallel plan',
    });
    expect(taskRun).toBeDefined();
    expect(taskRun!.taskBranch).toBe(LOCAL_WORKSPACE_BRANCH);
    expect(taskRun!.baseBranch).toBe(LOCAL_WORKSPACE_BRANCH);

    const completed = await orchestrator.waitForTask(taskRun!.id);
    expect(completed.status).toBe('COMPLETED');
    expect(maxObservedConcurrency).toBe(1);
    expect(readFileSync(join(plainDir, 'hello.txt'), 'utf8')).toBe('hello direct workspace\n');
    expect(readFileSync(join(plainDir, 'ui.txt'), 'utf8')).toBe('ui direct workspace\n');
    expect(existsSync(join(plainDir, '..', 'outside-escape.txt'))).toBe(false);
    expect(
      events.some(
        (ev) => ev.type === 'tool_trace' && ev.toolName === 'write_file' && ev.status === 'denied',
      ),
    ).toBe(true);

    const diff = await orchestrator.getTaskDiff(taskRun!.id);
    expect(diff).toEqual({
      taskRunId: taskRun!.id,
      taskBranch: LOCAL_WORKSPACE_BRANCH,
      baseBranch: LOCAL_WORKSPACE_BRANCH,
      diff: '',
      files: [],
    });

    // CrashRecoveryService on plain non-git folder
    const backend = repos.agents.getBySlug(project.id, '@backend')!;
    const crashedTask = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Recover on plain folder',
      status: 'RUNNING',
      taskBranch: LOCAL_WORKSPACE_BRANCH,
      baseBranch: LOCAL_WORKSPACE_BRANCH,
    });
    repos.tasks.createSubtask({
      taskRunId: crashedTask.id,
      assignedAgentId: backend.id,
      title: 'Recovered non-git subtask',
      acceptanceCriteria: 'Complete cleanly',
      status: 'RUNNING',
      worktreePath: plainDir,
    });

    const { orchestrator: recoveryOrch } = makeOrchestratorHarness(db, async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'tool-calls',
      usage: { promptTokens: 50, completionTokens: 15 },
      toolCalls: [
        {
          toolCallType: 'function',
          toolCallId: 'rec-nongit-done',
          toolName: 'complete_subtask',
          args: JSON.stringify({
            summary: 'Recovered non-git task',
            testsPassed: true,
            testOutputSummary: 'ok',
          }),
        },
      ],
    }));

    const recovered = await recoveryOrch.recoverOnStartup();
    expect(recovered.map((t) => t.id)).toContain(crashedTask.id);
    const recoveredDone = await recoveryOrch.waitForTask(crashedTask.id);
    expect(recoveredDone.status).toBe('COMPLETED');
    expect(existsSync(plainDir)).toBe(true);

    // ensureTaskBranch failure never leaves taskRun stranded in RUNNING/PLANNING with 0 subtasks
    const failingRegistry = new ModelRegistry({
      customLanguageModelFactory: () =>
        new MockLanguageModelV1({
          provider: 'mock',
          modelId: 'mock',
          doGenerate: async () => ({
            rawCall: { rawPrompt: null, rawSettings: {} },
            finishReason: 'stop',
            usage: { promptTokens: 10, completionTokens: 5 },
            text: 'noop',
          }),
        }),
    });
    const failingOrch = new OfficeOrchestrator({
      db,
      repos,
      llmGateway: new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: failingRegistry,
      }),
      embeddingService: new EmbeddingService(),
      worktreeManagerFactory: (rootPath) => {
        const wm = new WorktreeManager(rootPath);
        wm.ensureTaskBranch = async () => {
          throw new Error('simulated branch creation failure');
        };
        return wm;
      },
    });
    const failEvents: WsServerEvent[] = [];
    failingOrch.onEvent((ev) => failEvents.push(ev));

    const failedRes = await failingOrch.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '/gorev @backend should fail cleanly if ensureTaskBranch fails',
    });
    expect(failedRes.taskRun?.status).toBe('FAILED');
    expect(repos.tasks.listSubtasks(failedRes.taskRun!.id)).toHaveLength(0);
    expect(
      failEvents.some(
        (ev) =>
          ev.type === 'task_state_changed' &&
          ev.taskRun.id === failedRes.taskRun!.id &&
          ev.taskRun.status === 'FAILED',
      ),
    ).toBe(true);
    const mainChatMsgs = repos.messages.listByThread(thread.id, { visibility: 'main_chat' });
    expect(
      mainChatMsgs.some(
        (m) =>
          m.taskRunId === failedRes.taskRun!.id &&
          m.content.includes('simulated branch creation failure'),
      ),
    ).toBe(true);
  });

  it('Direct chat: "@qa hello" creates no task, replies as QA with only the user message + <=4 history (API provider)', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'ChatProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Main' });
    repos.agents.seedDefaultAgents();
    const qa = repos.agents.listForProject(project.id, { activeOnly: true }).find((a) => a.slug === '@qa')!;

    const prompts: any[] = [];
    const { orchestrator } = makeOrchestratorHarness(db, async (agent, options) => {
      prompts.push({ slug: agent.slug, prompt: options.prompt });
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 3 },
        text: `hi from ${agent.slug}`,
      };
    });

    for (let i = 0; i < 4; i += 1) {
      repos.messages.append({
        threadId: thread.id,
        senderType: 'user',
        visibility: 'main_chat',
        content: `older ${i}`,
      });
    }
    const res = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '@qa hello',
    });
    expect(res.taskRun).toBeUndefined();
    expect(res.directReplyMessage?.senderAgentId).toBe(qa.id);
    expect(res.directReplyMessage?.content).toBe('hi from @qa');
    expect(repos.tasks.listByProject(project.id)).toHaveLength(0);

    expect(prompts).toHaveLength(1);
    const flat = prompts[0].prompt as any[];
    expect(flat.every((m) => m.role !== 'system')).toBe(true);
    expect(flat.length).toBeLessThanOrEqual(4);
    const last = flat.at(-1);
    expect(JSON.stringify(last.content)).toContain('@qa hello');
    expect(JSON.stringify(flat)).toContain('older 3');
    expect(JSON.stringify(flat)).not.toContain('older 0');
  });

  it('Router unrecognized route falls back to CHAT (not ESCALATE_MANAGER) and creates no task', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'FallbackChatProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Main' });
    repos.agents.seedDefaultAgents();
    const manager = repos.agents.listForProject(project.id, { activeOnly: true }).find((a) => a.roleKind === 'manager')!;

    const { orchestrator } = makeOrchestratorHarness(db, async (agent) => {
      if (agent.roleKind === 'router') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 10, completionTokens: 5 },
          text: JSON.stringify({ route: 'UNRECOGNIZED_ROUTE', reason: 'not sure' }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 5 },
        text: 'Sohbet cevabi.',
      };
    });

    const decision = await orchestrator.getRouterService().classifyAndRoute({
      project,
      threadId: thread.id,
      content: 'selam',
    });
    expect(decision.route).toBe('CHAT');
    expect(decision.targetAgent?.id).toBe(manager.id);

    const res = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: 'selam',
    });
    expect(res.taskRun).toBeUndefined();
    expect(res.directReplyMessage?.senderAgentId).toBe(manager.id);
    expect(res.directReplyMessage?.content).toBe('Sohbet cevabi.');
    expect(repos.tasks.listByProject(project.id)).toHaveLength(0);
  });

  it('/gorev still creates a task; completion summary is posted by the manager', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const { db, repos } = makeDb();
    const project = repos.projects.create({ name: 'GorevProj', rootPath: repoDir });
    const thread = repos.threads.create({ projectId: project.id, title: 'Main' });
    repos.agents.seedDefaultAgents();
    const { orchestrator } = makeOrchestratorHarness(db, async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'tool-calls',
      usage: { promptTokens: 10, completionTokens: 5 },
      toolCalls: [
        {
          toolCallType: 'function',
          toolCallId: 'd1',
          toolName: 'complete_subtask',
          args: JSON.stringify({ summary: 'done', testsPassed: true, testOutputSummary: 'ok' }),
        },
      ],
    }));
    const res = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '@qa /gorev verify things',
    });
    expect(res.taskRun).toBeDefined();
    const done = await orchestrator.waitForTask(res.taskRun!.id);
    expect(done.status).toBe('COMPLETED');
    const manager = repos.agents.listForProject(project.id, { activeOnly: true }).find((a) => a.roleKind === 'manager')!;
    const msgs = repos.messages.listByThread(thread.id, { visibility: 'main_chat' });
    expect(msgs.some((m) => m.senderType === 'agent' && m.senderAgentId === manager.id)).toBe(true);
  });
});
