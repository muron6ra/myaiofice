import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type {
  ApprovalRequest,
  CircuitBreakerConfig,
  AgentProfile,
  MessageRecord,
  TokenLedgerEntry,
  ProjectConfig,
  TaskDiffFileDto,
  TaskDiffResponseDto,
  TaskRun,
  WsServerEvent,
} from '@myaioffice/shared';
import { TaskDiffResponseSchema, isLocalProvider } from '@myaioffice/shared';
import {
  OfficeDatabase,
  createRepositories,
  type Repositories,
} from '../db/index.js';
import {
  LOCAL_WORKSPACE_BRANCH,
  LocalMergeCoordinator,
  WorktreeManager,
  runGit,
} from '../git/index.js';
import type { EmbeddingService, LlmGateway } from '../llm/index.js';
import { McpHub } from '../mcp/index.js';
import {
  ContextAssembler,
  HybridRrfStore,
  ProjectDigestBuilder,
  RollingSummarizer,
} from '../memory/index.js';
import { PolicyGate, SecretRedactor } from '../security/index.js';
import { PolicyDeniedError } from '../tools/index.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { CrashRecoveryService } from './crash-recovery.js';
import { DiscussionRoom } from './discussion-room.js';
import { ManagerPlanner } from './manager-planner.js';
import { RouterService, stripTaskCommand } from './router-service.js';
import {
  TaskLedgerTracker,
  safeEmitEvent,
  type OrchestratorEventHandler,
} from './shared.js';
import { TaskDagScheduler } from './task-dag-scheduler.js';

export type TaskDiffResponse = TaskDiffResponseDto;

export interface OfficeOrchestratorDeps {
  db?: OfficeDatabase;
  repos?: Repositories;
  llmGateway: LlmGateway;
  embeddingService: EmbeddingService;
  mcpHub?: McpHub;
  policyGate?: PolicyGate;
  secretRedactor?: SecretRedactor;
  projectDigestBuilder?: ProjectDigestBuilder;
  rollingSummarizer?: RollingSummarizer;
  hybridRrfStore?: HybridRrfStore;
  contextAssembler?: ContextAssembler;
  worktreeManagerFactory?: (rootPath: string) => WorktreeManager;
  mergeCoordinatorFactory?: (
    worktreeManager: WorktreeManager,
    project: ProjectConfig,
  ) => LocalMergeCoordinator;
  maxConcurrency?: number;
  streaming?: boolean;
  dbPath?: string;
}

export interface HandleUserMessageInput {
  projectId: string;
  threadId: string;
  content: string;
  targetAgentSlug?: string;
  circuitBreakerMode?: 'enabled' | 'disabled';
  localOnly?: boolean;
}

export interface HandleUserMessageResult {
  userMessage: MessageRecord;
  taskRun?: TaskRun;
  directReplyMessage?: MessageRecord;
}

export interface ResumeAfterApprovalInput {
  approvalId: string;
  approved: boolean;
  reviewerNote?: string;
}

export interface ResumeFromUserInputParams {
  taskRunId: string;
  userReply: string;
}

function summarizeGoalTitle(goal: string): string {
  const singleLine = goal.replace(/\s+/g, ' ').trim();
  return singleLine.length > 72 ? `${singleLine.slice(0, 69)}...` : singleLine;
}

function mapGitStatusLetter(raw: string): TaskDiffFileDto['status'] {
  const code = raw.trim().charAt(0).toUpperCase();
  if (code === 'A') return 'added';
  if (code === 'D') return 'deleted';
  if (code === 'R') return 'renamed';
  return 'modified';
}

async function runShellCommandDirect(
  command: string,
  cwd: string,
  timeoutMs: number = 30_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString('utf8')).slice(0, 16_000);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(0, 16_000);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Top-level facade coordinating message routing, DAG planning, parallel isolated
 * worktree execution, inter-agent discussions, PolicyGate approvals, circuit breakers,
 * and startup crash recovery.
 */
export class OfficeOrchestrator {
  private readonly repos: Repositories;
  private readonly llmGateway: LlmGateway;
  private readonly policyGate: PolicyGate;
  private readonly secretRedactor: SecretRedactor;
  private readonly dbPath?: string;
  private readonly mcpHub: McpHub;
  private readonly projectDigestBuilder: ProjectDigestBuilder;
  private readonly rollingSummarizer: RollingSummarizer;
  private readonly hybridRrfStore: HybridRrfStore;
  private readonly contextAssembler: ContextAssembler;
  private readonly ledgerTracker: TaskLedgerTracker;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly routerService: RouterService;
  private readonly managerPlanner: ManagerPlanner;
  private readonly discussionRoom: DiscussionRoom;
  private readonly scheduler: TaskDagScheduler;
  private readonly crashRecovery: CrashRecoveryService;

  private readonly worktreeManagers = new Map<string, WorktreeManager>();
  private readonly mergeCoordinators = new Map<string, LocalMergeCoordinator>();
  private readonly worktreeManagerFactory: (rootPath: string) => WorktreeManager;
  private readonly mergeCoordinatorFactory: (
    worktreeManager: WorktreeManager,
    project: ProjectConfig,
  ) => LocalMergeCoordinator;

  private readonly listeners = new Set<OrchestratorEventHandler>();
  private readonly activeRuns = new Map<string, Promise<TaskRun>>();
  private readonly taskLocks = new Map<string, Promise<void>>();
  private readonly resolvingApprovalIds = new Set<string>();
  private readonly streaming: boolean;
  private readonly shutdownController = new AbortController();

  constructor(deps: OfficeOrchestratorDeps) {
    if (!deps.repos && !deps.db) {
      throw new Error('OfficeOrchestrator requires either "repos" or "db"');
    }
    this.repos = deps.repos ?? createRepositories(deps.db!);
    this.llmGateway = deps.llmGateway;
    this.streaming = deps.streaming ?? false;
    this.policyGate = deps.policyGate ?? new PolicyGate({ dbPath: deps.dbPath });
    this.secretRedactor = deps.secretRedactor ?? new SecretRedactor();
    this.dbPath = deps.dbPath;
    this.mcpHub =
      deps.mcpHub ??
      new McpHub({
        mcpRepo: this.repos.mcp,
        policyGate: this.policyGate,
        approvalRepo: this.repos.approvals,
        secretRedactor: this.secretRedactor,
      });

    this.projectDigestBuilder =
      deps.projectDigestBuilder ?? new ProjectDigestBuilder(this.repos.projects);
    this.rollingSummarizer =
      deps.rollingSummarizer ??
      new RollingSummarizer({
        threadRepo: this.repos.threads,
        messageRepo: this.repos.messages,
      });
    this.hybridRrfStore =
      deps.hybridRrfStore ??
      new HybridRrfStore({
        memoryRepo: this.repos.memory,
        embeddingService: deps.embeddingService,
      });
    this.contextAssembler =
      deps.contextAssembler ??
      new ContextAssembler({
        projectDigestBuilder: this.projectDigestBuilder,
        threadRepo: this.repos.threads,
        messageRepo: this.repos.messages,
        hybridRrfStore: this.hybridRrfStore,
        agentRepo: this.repos.agents,
      });

    this.worktreeManagerFactory =
      deps.worktreeManagerFactory ?? ((rootPath) => new WorktreeManager(rootPath));
    this.mergeCoordinatorFactory =
      deps.mergeCoordinatorFactory ??
      ((wm, project) =>
        new LocalMergeCoordinator(wm, { protectedBranches: project.protectedBranches }));

    const emit: OrchestratorEventHandler = (ev) => this.emit(ev);

    this.ledgerTracker = new TaskLedgerTracker(this.repos, emit);
    this.circuitBreaker = new CircuitBreaker({ taskRepo: this.repos.tasks });

    this.routerService = new RouterService({
      agentRepo: this.repos.agents,
      contextAssembler: this.contextAssembler,
      llmGateway: this.llmGateway,
      onEvent: emit,
    });

    this.managerPlanner = new ManagerPlanner({
      agentRepo: this.repos.agents,
      taskRepo: this.repos.tasks,
      contextAssembler: this.contextAssembler,
      llmGateway: this.llmGateway,
      ledgerTracker: this.ledgerTracker,
      onEvent: emit,
    });

    this.discussionRoom = new DiscussionRoom({
      agentRepo: this.repos.agents,
      taskRepo: this.repos.tasks,
      messageRepo: this.repos.messages,
      approvalRepo: this.repos.approvals,
      contextAssembler: this.contextAssembler,
      llmGateway: this.llmGateway,
      circuitBreaker: this.circuitBreaker,
      ledgerTracker: this.ledgerTracker,
      policyGate: this.policyGate,
      secretRedactor: this.secretRedactor,
      dbPath: deps.dbPath,
      onEvent: emit,
    });

    const getWm = (project: ProjectConfig) => this.getWorktreeManager(project);
    const getMc = (project: ProjectConfig) => this.getMergeCoordinator(project);

    this.scheduler = new TaskDagScheduler({
      repos: this.repos,
      llmGateway: this.llmGateway,
      contextAssembler: this.contextAssembler,
      hybridRrfStore: this.hybridRrfStore,
      rollingSummarizer: this.rollingSummarizer,
      circuitBreaker: this.circuitBreaker,
      discussionRoom: this.discussionRoom,
      managerPlanner: this.managerPlanner,
      policyGate: this.policyGate,
      secretRedactor: this.secretRedactor,
      ledgerTracker: this.ledgerTracker,
      mcpHub: this.mcpHub,
      getWorktreeManager: getWm,
      getMergeCoordinator: getMc,
      maxConcurrency: deps.maxConcurrency,
      streaming: deps.streaming,
      dbPath: deps.dbPath,
      shutdownSignal: this.shutdownController.signal,
      onEvent: emit,
    });

    this.crashRecovery = new CrashRecoveryService({
      repos: this.repos,
      managerPlanner: this.managerPlanner,
      getWorktreeManager: getWm,
      scheduleTaskRun: (taskRunId) => this.startBackgroundRun(taskRunId),
      ledgerTracker: this.ledgerTracker,
      onEvent: emit,
    });
  }

  onEvent(handler: (ev: WsServerEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  getRepos(): Repositories {
    return this.repos;
  }

  getRouterService(): RouterService {
    return this.routerService;
  }

  getManagerPlanner(): ManagerPlanner {
    return this.managerPlanner;
  }

  getDiscussionRoom(): DiscussionRoom {
    return this.discussionRoom;
  }

  getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }

  getScheduler(): TaskDagScheduler {
    return this.scheduler;
  }

  getCrashRecovery(): CrashRecoveryService {
    return this.crashRecovery;
  }

  async handleUserMessage(
    input: HandleUserMessageInput,
  ): Promise<HandleUserMessageResult> {
    if (this.shutdownController.signal.aborted) {
      throw new Error('OfficeOrchestrator is shutting down');
    }
    const project = this.repos.projects.getById(input.projectId);
    if (!project) {
      throw new Error(`Project "${input.projectId}" not found`);
    }
    const thread = this.repos.threads.getById(input.threadId);
    if (!thread || thread.projectId !== project.id) {
      throw new Error(`Thread "${input.threadId}" not found for project "${project.id}"`);
    }

    const blockedTask = this.repos.tasks
      .listByProject(project.id)
      .filter((t) => t.threadId === thread.id && t.status === 'BLOCKED_ON_USER')
      .at(-1);
    const trimmedContent = input.content.trim();
    const isExplicitOverrideOrCancel =
      Boolean(input.targetAgentSlug?.trim()) ||
      /^\/(?:cancel|abort|stop|new|reset|override)\b/i.test(trimmedContent) ||
      /^(?:cancel|abort)\s+(?:this\s+)?task\b/i.test(trimmedContent);

    if (blockedTask && !isExplicitOverrideOrCancel) {
      const resumedTask = await this.resumeFromUserInput({
        taskRunId: blockedTask.id,
        userReply: input.content,
      });
      const recentUserMsgs = this.repos.messages
        .listRecent(thread.id, 10, 'main_chat')
        .filter((m) => m.senderType === 'user' && m.taskRunId === resumedTask.id);
      const userMessage =
        recentUserMsgs.at(-1) ??
        this.repos.messages.listRecent(thread.id, 1, 'main_chat').at(-1)!;
      return { userMessage, taskRun: resumedTask };
    }

    const userMessage = this.repos.messages.append({
      threadId: thread.id,
      senderType: 'user',
      visibility: 'main_chat',
      content: input.content,
      ...(input.targetAgentSlug
        ? { metadata: { targetAgentSlug: input.targetAgentSlug } }
        : {}),
    });
    this.emit({
      type: 'message_created',
      projectId: project.id,
      threadId: thread.id,
      message: userMessage,
    });

    const decision = await this.routerService.classifyAndRoute({
      project,
      threadId: thread.id,
      content: input.content,
      targetAgentSlug: input.targetAgentSlug,
      localOnly: input.localOnly,
    });

    if (input.localOnly && decision.targetAgent && !isLocalProvider(decision.targetAgent.provider)) {
      throw new Error(
        `Basit Mod yalnızca yerel (Ollama veya Yerel CLI) ajanlarla çalışır. "${decision.targetAgent.slug}" bulut sağlayıcı (${decision.targetAgent.provider}) kullanıyor.`,
      );
    }

    if (decision.route === 'CHAT') {
      if (!decision.targetAgent) {
        throw new Error('No active agent available for direct chat');
      }
      const chatReply = await this.directChat(project, thread.id, decision.targetAgent, input.content);
      return { userMessage, directReplyMessage: chatReply };
    }

    const taskGoal = stripTaskCommand(input.content) || input.content;

    if (decision.route === 'DIRECT_REPLY') {
      const directReplyMessage = this.repos.messages.append({
        threadId: thread.id,
        senderType: 'agent',
        senderAgentId: decision.targetAgent?.id ?? null,
        visibility: 'main_chat',
        content: decision.directReply ?? decision.reason,
      });
      this.emit({
        type: 'message_created',
        projectId: project.id,
        threadId: thread.id,
        message: directReplyMessage,
      });
      await this.rollingSummarizer.maybeSummarizeThread(thread.id);
      return { userMessage, directReplyMessage };
    }

    const worktreeManager = this.getWorktreeManager(project);
    const isGit = await worktreeManager.isGitRepoWithCommits();
    const baseBranch = isGit
      ? ((await worktreeManager.getCurrentBranch()) ?? 'HEAD')
      : LOCAL_WORKSPACE_BRANCH;
    const cbConfig: CircuitBreakerConfig = {
      ...project.defaultCbConfig,
      ...(input.circuitBreakerMode ? { mode: input.circuitBreakerMode } : {}),
    };

    if (decision.route === 'ASSIGN_SPECIALIST' && decision.targetAgent) {
      const taskRun = this.repos.tasks.createTask({
        projectId: project.id,
        threadId: thread.id,
        goal: taskGoal,
        status: 'RUNNING',
        ...(isGit ? {} : { taskBranch: LOCAL_WORKSPACE_BRANCH }),
        baseBranch,
        cbConfig,
        workingState: {
          goal: taskGoal,
          decisions: [`Routed directly to ${decision.targetAgent.slug}: ${decision.reason}`],
          changedFiles: [],
        },
      });
      const failedTask = await this.ensureTaskBranchOrFail(project, taskRun, worktreeManager);
      if (failedTask) {
        return { userMessage, taskRun: failedTask };
      }

      this.emit({
        type: 'task_state_changed',
        projectId: project.id,
        taskRun,
      });

      const subtask = this.repos.tasks.createSubtask({
        taskRunId: taskRun.id,
        assignedAgentId: decision.targetAgent.id,
        title: summarizeGoalTitle(taskGoal),
        acceptanceCriteria: taskGoal,
        dependsOnIds: [],
        status: 'READY',
      });
      this.emit({
        type: 'subtask_updated',
        projectId: project.id,
        subtask,
      });

      void this.startBackgroundRun(taskRun.id);
      return { userMessage, taskRun };
    }

    // ESCALATE_MANAGER: create PLANNING taskRun and plan + execute in background
    const taskRun = this.repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: taskGoal,
      status: 'PLANNING',
      ...(isGit ? {} : { taskBranch: LOCAL_WORKSPACE_BRANCH }),
      baseBranch,
      cbConfig,
      workingState: {
        goal: taskGoal,
        decisions: [`Escalated to manager: ${decision.reason}`],
        changedFiles: [],
      },
    });
    const failedTask = await this.ensureTaskBranchOrFail(project, taskRun, worktreeManager);
    if (failedTask) {
      return { userMessage, taskRun: failedTask };
    }

    this.emit({
      type: 'task_state_changed',
      projectId: project.id,
      taskRun,
    });

    void this.startBackgroundRun(taskRun.id, {
      needsPlanning: true,
      project,
      threadId: thread.id,
      userGoal: taskGoal,
      ...(input.localOnly ? { localOnly: true } : {}),
    });

    return { userMessage, taskRun };
  }

  /**
   * Direct chat: no TaskRun/Subtask/worktree. The model sees ONLY the user message
   * (plus the last 4 main_chat messages for stateless API providers).
   */
  async directChat(
    project: ProjectConfig,
    threadId: string,
    agent: AgentProfile,
    content: string,
  ): Promise<MessageRecord> {
    const isCli = agent.provider === 'cli_agent';
    const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    if (isCli) {
      messages.push({ role: 'user', content });
    } else {
      const history = this.repos.messages
        .listRecent(threadId, 4, 'main_chat')
        .filter((m) => m.content.trim().length > 0);
      for (const m of history) {
        messages.push({ role: m.senderType === 'user' ? 'user' : 'assistant', content: m.content });
      }
      const last = messages.at(-1);
      if (!last || last.role !== 'user' || last.content !== content) {
        messages.push({ role: 'user', content });
      }
    }
    const turnParams = {
      agentId: agent.id,
      projectId: project.id,
      taskRunId: null,
      chatMode: true,
      cliSessionKey: `chat:${threadId}:${agent.id}`,
      worktreePath: project.rootPath,
      messages,
      maxSteps: 1,
      ...(this.shutdownController.signal ? { abortSignal: this.shutdownController.signal } : {}),
    };
    let text = '';
    let ledgerEntry: TokenLedgerEntry | undefined;
    if (this.streaming) {
      for await (const ev of this.llmGateway.streamTurn(turnParams)) {
        if (ev.type === 'text-delta') {
          text += ev.textDelta;
          this.emit({
            type: 'token_delta',
            projectId: project.id,
            threadId,
            agentId: agent.id,
            delta: ev.textDelta,
          });
        } else if (ev.type === 'error') {
          throw ev.error;
        } else if (ev.type === 'finish') {
          ledgerEntry = ev.result.ledgerEntry;
          if (!text) {
            text = ev.result.text;
          }
        }
      }
    } else {
      const turn = await this.llmGateway.generateTurn(turnParams);
      text = turn.text;
      ledgerEntry = turn.ledgerEntry;
      if (text.trim().length > 0) {
        this.emit({
          type: 'token_delta',
          projectId: project.id,
          threadId,
          agentId: agent.id,
          delta: text,
        });
      }
    }
    if (ledgerEntry) {
      this.emit({ type: 'cost_updated', projectId: project.id, entry: ledgerEntry });
    }
    const reply = this.repos.messages.append({
      threadId,
      senderType: 'agent',
      senderAgentId: agent.id,
      visibility: 'main_chat',
      content: text.trim().length > 0 ? text.trim() : '(empty reply)',
    });
    this.emit({ type: 'message_created', projectId: project.id, threadId, message: reply });
    await this.rollingSummarizer.maybeSummarizeThread(threadId);
    return reply;
  }

  async waitForTask(taskRunId: string): Promise<TaskRun> {
    while (this.activeRuns.has(taskRunId)) {
      await this.activeRuns.get(taskRunId);
    }
    const task = this.repos.tasks.getTask(taskRunId);
    if (!task) {
      throw new Error(`TaskRun "${taskRunId}" not found`);
    }
    return task;
  }

  /**
   * Signals active scheduler runs to pause cleanly before their next turn and waits
   * for all in-flight runs to settle so database resources can be closed safely.
   */
  async shutdown(): Promise<void> {
    if (!this.shutdownController.signal.aborted) {
      this.shutdownController.abort();
    }
    while (this.activeRuns.size > 0) {
      await Promise.allSettled(Array.from(this.activeRuns.values()));
    }
  }

  private withTaskLock<T>(taskRunId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.taskLocks.get(taskRunId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.taskLocks.set(taskRunId, tail);
    void tail.finally(() => {
      if (this.taskLocks.get(taskRunId) === tail) {
        this.taskLocks.delete(taskRunId);
      }
    });
    return run;
  }

  async resumeAfterApproval(
    input: ResumeAfterApprovalInput,
  ): Promise<ApprovalRequest> {
    const initialApproval = this.repos.approvals.getById(input.approvalId);
    if (!initialApproval) {
      throw new Error(`ApprovalRequest "${input.approvalId}" not found`);
    }

    return await this.withTaskLock(initialApproval.taskRunId, async () => {
      // Wait for any concurrently unwinding run loop on this task before mutating state
      while (this.activeRuns.has(initialApproval.taskRunId)) {
        await this.activeRuns.get(initialApproval.taskRunId);
      }

      const existing = this.repos.approvals.getById(input.approvalId);
      if (!existing) {
        throw new Error(`ApprovalRequest "${input.approvalId}" not found`);
      }
      if (existing.status !== 'PENDING') {
        throw new Error(`Approval request "${existing.id}" is already ${existing.status}`);
      }
      if (this.resolvingApprovalIds.has(existing.id)) {
        throw new Error(`Approval request "${existing.id}" is already being resolved`);
      }

      const taskRun = this.repos.tasks.getTask(existing.taskRunId);
      if (!taskRun) {
        throw new Error(`TaskRun "${existing.taskRunId}" not found`);
      }
      if (taskRun.status === 'COMPLETED' || taskRun.status === 'FAILED') {
        throw new Error(
          `TaskRun "${taskRun.id}" is already ${taskRun.status} and cannot process approval "${existing.id}"`,
        );
      }
      const project = this.repos.projects.getById(taskRun.projectId);
      if (!project) {
        throw new Error(`Project "${taskRun.projectId}" not found`);
      }

      this.ledgerTracker.seedExisting(taskRun.id);
      this.resolvingApprovalIds.add(existing.id);

      try {
        if (!input.approved) {
          const resolved = this.repos.approvals.resolve(
            existing.id,
            'REJECTED',
            input.reviewerNote ?? null,
          );
          if (!resolved) {
            throw new Error(`ApprovalRequest "${existing.id}" could not be resolved`);
          }

          this.emit({
            type: 'approval_resolved',
            projectId: project.id,
            approval: resolved,
          });

          const rejMsg = this.repos.messages.append({
            threadId: taskRun.threadId,
            taskRunId: taskRun.id,
            subtaskId: existing.subtaskId,
            senderType: 'user',
            visibility: 'main_chat',
            content: `Approval rejected (${existing.actionKind}): ${input.reviewerNote ?? 'No note provided.'}`,
          });
          this.emit({
            type: 'message_created',
            projectId: project.id,
            threadId: taskRun.threadId,
            message: rejMsg,
          });

          const targetSubtaskId = this.ensureRevisableSubtask(
            project.id,
            taskRun.id,
            existing.subtaskId,
          );

          const remainingPending = this.repos.approvals
            .listPending(project.id)
            .filter((a) => a.taskRunId === taskRun.id);
          const latestTask = this.repos.tasks.getTask(taskRun.id) ?? taskRun;

          if (remainingPending.length > 0) {
            const nextPending = remainingPending[0]!;
            const stillWaiting = this.repos.tasks.updateTaskProgress(taskRun.id, {
              status: 'APPROVAL_REQUIRED',
              workingState: {
                ...latestTask.workingState,
                pendingApprovalId: nextPending.id,
                pendingSubtaskId: nextPending.subtaskId ?? targetSubtaskId ?? undefined,
                lastRejection: {
                  approvalId: resolved.id,
                  actionKind: resolved.actionKind,
                  reviewerNote: input.reviewerNote ?? 'Rejected by user',
                },
                decisions: [
                  ...(latestTask.workingState.decisions ?? []),
                  `Approval REJECTED (${resolved.actionKind}): ${input.reviewerNote ?? 'Rejected by user'}`,
                ],
              },
            });
            if (stillWaiting) {
              this.emit({
                type: 'task_state_changed',
                projectId: project.id,
                taskRun: stillWaiting,
              });
            }
            return resolved;
          }

          const resumed = this.repos.tasks.updateTaskProgress(taskRun.id, {
            status: 'RUNNING',
            workingState: {
              ...latestTask.workingState,
              pendingApprovalId: undefined,
              pendingSubtaskId: targetSubtaskId ?? undefined,
              lastRejection: {
                approvalId: resolved.id,
                actionKind: resolved.actionKind,
                reviewerNote: input.reviewerNote ?? 'Rejected by user',
              },
              decisions: [
                ...(latestTask.workingState.decisions ?? []),
                `Approval REJECTED (${resolved.actionKind}): ${input.reviewerNote ?? 'Rejected by user'}`,
              ],
            },
          });
          if (resumed) {
            this.emit({
              type: 'task_state_changed',
              projectId: project.id,
              taskRun: resumed,
            });
          }

          void this.startBackgroundRun(taskRun.id);
          return resolved;
        }

        // Approved === true: validate & execute side effect BEFORE finalizing APPROVED
        const effect = await this.executeApprovedSideEffect(project, taskRun, existing);

        if (effect.outcome === 'POLICY_DENIED') {
          const rejected =
            this.repos.approvals.resolve(
              existing.id,
              'REJECTED',
              `PolicyGate denied: ${effect.reason}`,
            ) ?? existing;
          this.emit({
            type: 'approval_resolved',
            projectId: project.id,
            approval: rejected,
          });

          const latestTask = this.repos.tasks.getTask(taskRun.id) ?? taskRun;
          const failed = this.repos.tasks.updateTaskProgress(taskRun.id, {
            status: 'FAILED',
            workingState: {
              ...latestTask.workingState,
              pendingApprovalId: undefined,
              openBlockers: [...(latestTask.workingState.openBlockers ?? []), effect.reason],
            },
          });
          if (failed) {
            this.emit({
              type: 'task_state_changed',
              projectId: project.id,
              taskRun: failed,
            });
          }
          const denyMsg = this.repos.messages.append({
            threadId: taskRun.threadId,
            taskRunId: taskRun.id,
            subtaskId: existing.subtaskId,
            senderType: 'system',
            visibility: 'main_chat',
            content: `PolicyGate denied approved command: ${effect.reason}`,
          });
          this.emit({
            type: 'message_created',
            projectId: project.id,
            threadId: taskRun.threadId,
            message: denyMsg,
          });
          throw effect.error;
        }

        if (effect.outcome === 'MERGE_CONFLICT') {
          const conflictNote = `Merge conflict onto "${effect.targetBranch}": ${effect.conflictFiles.join(', ')}`;
          const rejected =
            this.repos.approvals.resolve(existing.id, 'REJECTED', conflictNote) ?? existing;
          this.emit({
            type: 'approval_resolved',
            projectId: project.id,
            approval: rejected,
          });

          const latestTask = this.repos.tasks.getTask(taskRun.id) ?? taskRun;
          await this.managerPlanner.createMergeConflictSubtask({
            taskRun: latestTask,
            conflictFiles: effect.conflictFiles,
            conflictingSubtaskTitle: `Approved merge into ${effect.targetBranch}`,
            preferredAgentId: existing.agentId,
          });

          const remainingPending = this.repos.approvals
            .listPending(project.id)
            .filter((a) => a.taskRunId === taskRun.id);

          const conflictMsg = this.repos.messages.append({
            threadId: taskRun.threadId,
            taskRunId: taskRun.id,
            subtaskId: existing.subtaskId,
            senderType: 'system',
            visibility: 'main_chat',
            content: `${conflictNote}. Scheduled MERGE_CONFLICT_RESOLUTION subtask on "${taskRun.taskBranch}".`,
          });
          this.emit({
            type: 'message_created',
            projectId: project.id,
            threadId: taskRun.threadId,
            message: conflictMsg,
          });

          if (remainingPending.length > 0) {
            const nextPending = remainingPending[0]!;
            const stillWaiting = this.repos.tasks.updateTaskProgress(taskRun.id, {
              status: 'APPROVAL_REQUIRED',
              workingState: {
                ...latestTask.workingState,
                pendingApprovalId: nextPending.id,
                pendingSubtaskId: nextPending.subtaskId ?? undefined,
                decisions: [...(latestTask.workingState.decisions ?? []), conflictNote],
              },
            });
            if (stillWaiting) {
              this.emit({
                type: 'task_state_changed',
                projectId: project.id,
                taskRun: stillWaiting,
              });
            }
            return rejected;
          }

          const resumed = this.repos.tasks.updateTaskProgress(taskRun.id, {
            status: 'RUNNING',
            workingState: {
              ...latestTask.workingState,
              pendingApprovalId: undefined,
              decisions: [...(latestTask.workingState.decisions ?? []), conflictNote],
            },
          });
          if (resumed) {
            this.emit({
              type: 'task_state_changed',
              projectId: project.id,
              taskRun: resumed,
            });
          }

          void this.startBackgroundRun(taskRun.id);
          return rejected;
        }

        const resolved = this.repos.approvals.resolve(
          existing.id,
          'APPROVED',
          input.reviewerNote ?? null,
        );
        if (!resolved) {
          throw new Error(`ApprovalRequest "${existing.id}" could not be resolved`);
        }
        this.emit({
          type: 'approval_resolved',
          projectId: project.id,
          approval: resolved,
        });

        const latestTask = this.repos.tasks.getTask(taskRun.id) ?? taskRun;
        const prevEnvPaths = Array.isArray(latestTask.workingState.approvedEnvPaths)
          ? latestTask.workingState.approvedEnvPaths.filter((p): p is string => typeof p === 'string')
          : [];
        const nextEnvPaths =
          effect.outcome === 'APPLIED' && effect.approvedEnvPath
            ? [...new Set([...prevEnvPaths, effect.approvedEnvPath])]
            : prevEnvPaths;

        const remainingPending = this.repos.approvals
          .listPending(project.id)
          .filter((a) => a.taskRunId === taskRun.id);

        if (remainingPending.length > 0) {
          const nextPending = remainingPending[0]!;
          const stillWaiting = this.repos.tasks.updateTaskProgress(taskRun.id, {
            status: 'APPROVAL_REQUIRED',
            workingState: {
              ...latestTask.workingState,
              pendingApprovalId: nextPending.id,
              pendingSubtaskId: nextPending.subtaskId ?? undefined,
              lastRejection: undefined,
              approvedEnvPaths: nextEnvPaths,
              lastApprovedActionSummary: effect.summary,
              decisions: [...(latestTask.workingState.decisions ?? []), effect.summary],
            },
          });
          if (stillWaiting) {
            this.emit({
              type: 'task_state_changed',
              projectId: project.id,
              taskRun: stillWaiting,
            });
          }
          return resolved;
        }

        const subtasks = this.repos.tasks.listSubtasks(taskRun.id);
        const hasPendingWork = subtasks.some((s) => s.status !== 'COMPLETED');

        if (hasPendingWork) {
          const resumed = this.repos.tasks.updateTaskProgress(taskRun.id, {
            status: 'RUNNING',
            workingState: {
              ...latestTask.workingState,
              pendingApprovalId: undefined,
              lastRejection: undefined,
              approvedEnvPaths: nextEnvPaths,
              lastApprovedActionSummary: effect.summary,
              decisions: [...(latestTask.workingState.decisions ?? []), effect.summary],
            },
          });
          if (resumed) {
            this.emit({
              type: 'task_state_changed',
              projectId: project.id,
              taskRun: resumed,
            });
          }
          void this.startBackgroundRun(taskRun.id);
          return resolved;
        }

        const finalStatus = effect.outcome === 'FAILED' ? 'FAILED' : 'COMPLETED';
        const finalized = this.repos.tasks.updateTaskProgress(taskRun.id, {
          status: finalStatus,
          workingState: {
            ...latestTask.workingState,
            pendingApprovalId: undefined,
            lastRejection: undefined,
            approvedEnvPaths: nextEnvPaths,
            lastApprovedActionSummary: effect.summary,
            decisions: [...(latestTask.workingState.decisions ?? []), effect.summary],
          },
        });
        if (finalized) {
          this.emit({
            type: 'task_state_changed',
            projectId: project.id,
            taskRun: finalized,
          });
        }
        const approvedMsg = this.repos.messages.append({
          threadId: taskRun.threadId,
          taskRunId: taskRun.id,
          subtaskId: existing.subtaskId,
          senderType: 'system',
          visibility: 'main_chat',
          content: effect.summary,
        });
        this.emit({
          type: 'message_created',
          projectId: project.id,
          threadId: taskRun.threadId,
          message: approvedMsg,
        });

        return resolved;
      } finally {
        this.resolvingApprovalIds.delete(existing.id);
      }
    });
  }

  async resumeFromUserInput(input: ResumeFromUserInputParams): Promise<TaskRun> {
    return await this.withTaskLock(input.taskRunId, async () => {
      while (this.activeRuns.has(input.taskRunId)) {
        await this.activeRuns.get(input.taskRunId);
      }

      const taskRun = this.repos.tasks.getTask(input.taskRunId);
      if (!taskRun) {
        throw new Error(`TaskRun "${input.taskRunId}" not found`);
      }
      const project = this.repos.projects.getById(taskRun.projectId);
      if (!project) {
        throw new Error(`Project "${taskRun.projectId}" not found`);
      }

      this.ledgerTracker.seedExisting(taskRun.id);

      const userMsg = this.repos.messages.append({
        threadId: taskRun.threadId,
        taskRunId: taskRun.id,
        senderType: 'user',
        visibility: 'main_chat',
        content: input.userReply,
      });
      this.emit({
        type: 'message_created',
        projectId: project.id,
        threadId: taskRun.threadId,
        message: userMsg,
      });

      const conflictTargets = new Set(
        taskRun.workingState.conflictResolutions &&
          typeof taskRun.workingState.conflictResolutions === 'object'
          ? Object.values(taskRun.workingState.conflictResolutions as Record<string, string>)
          : [],
      );

      const subtasks = this.repos.tasks.listSubtasks(taskRun.id);
      for (const sub of subtasks) {
        if (sub.status === 'BLOCKED' && !conflictTargets.has(sub.id)) {
          const unblocked = this.repos.tasks.updateSubtask(sub.id, { status: 'READY' });
          if (unblocked) {
            this.emit({
              type: 'subtask_updated',
              projectId: project.id,
              subtask: unblocked,
            });
          }
        }
      }

      const updated = this.repos.tasks.updateTaskProgress(taskRun.id, {
        status: 'RUNNING',
        workingState: {
          ...taskRun.workingState,
          openBlockers: [],
          lastUserReply: input.userReply,
          decisions: [
            ...(taskRun.workingState.decisions ?? []),
            `User clarification: ${input.userReply}`,
          ],
        },
      });
      if (!updated) {
        throw new Error(`Failed to update TaskRun "${taskRun.id}"`);
      }

      this.emit({
        type: 'task_state_changed',
        projectId: project.id,
        taskRun: updated,
      });

      void this.startBackgroundRun(taskRun.id);
      return updated;
    });
  }

  async updateCircuitBreaker(
    taskRunId: string,
    patch: Partial<CircuitBreakerConfig>,
  ): Promise<TaskRun> {
    return await this.withTaskLock(taskRunId, async () => {
      while (this.activeRuns.has(taskRunId)) {
        await this.activeRuns.get(taskRunId);
      }

      const existing = this.repos.tasks.getTask(taskRunId);
      if (!existing) {
        throw new Error(`TaskRun "${taskRunId}" not found`);
      }

      this.ledgerTracker.seedExisting(taskRunId);

      const updatedInitial = this.repos.tasks.updateCircuitBreaker(taskRunId, patch);
      if (!updatedInitial) {
        throw new Error(`TaskRun "${taskRunId}" not found`);
      }
      let updated: TaskRun = updatedInitial;

      if (updated.status === 'CIRCUIT_BROKEN') {
        const targetTaskId = updated.id;
        const subtasks = this.repos.tasks.listSubtasks(taskRunId);
        const discussionRounds = this.repos.messages
          .listByThread(updated.threadId, { visibility: 'internal_discussion' })
          .filter((m) => m.taskRunId === targetTaskId && m.metadata?.direction === 'question')
          .length;
        const stillTripped = this.circuitBreaker.isTaskStillTripped(
          updated,
          subtasks,
          discussionRounds,
        );
        if (!stillTripped) {
          for (const sub of subtasks) {
            if (sub.status === 'RUNNING') {
              const ready = this.repos.tasks.updateSubtask(sub.id, { status: 'READY' });
              if (ready) {
                this.emit({
                  type: 'subtask_updated',
                  projectId: updated.projectId,
                  subtask: ready,
                });
              }
            }
          }
          updated =
            this.repos.tasks.updateTaskProgress(taskRunId, {
              status: 'RUNNING',
              workingState: {
                ...updated.workingState,
                discussionLimitTripped: false,
                openBlockers: [],
              },
            }) ?? updated;

          this.emit({
            type: 'task_state_changed',
            projectId: updated.projectId,
            taskRun: updated,
          });

          void this.startBackgroundRun(taskRunId);
          return updated;
        }
      }

      this.emit({
        type: 'task_state_changed',
        projectId: updated.projectId,
        taskRun: updated,
      });
      return updated;
    });
  }

  async getTaskDiff(taskRunId: string): Promise<TaskDiffResponseDto> {
    const taskRun = this.repos.tasks.getTask(taskRunId);
    if (!taskRun) {
      throw new Error(`TaskRun "${taskRunId}" not found`);
    }
    const project = this.repos.projects.getById(taskRun.projectId);
    if (!project) {
      throw new Error(`Project "${taskRun.projectId}" not found`);
    }

    const worktreeManager = this.getWorktreeManager(project);
    if (
      taskRun.taskBranch === LOCAL_WORKSPACE_BRANCH ||
      !(await worktreeManager.isGitRepoWithCommits())
    ) {
      return TaskDiffResponseSchema.parse({
        taskRunId: taskRun.id,
        taskBranch: taskRun.taskBranch,
        baseBranch: taskRun.baseBranch,
        diff: '',
        files: [],
      });
    }

    const hasTaskBranch = await worktreeManager.refExists(`refs/heads/${taskRun.taskBranch}`);
    if (!hasTaskBranch) {
      return TaskDiffResponseSchema.parse({
        taskRunId: taskRun.id,
        taskBranch: taskRun.taskBranch,
        baseBranch: taskRun.baseBranch,
        diff: '',
        files: [],
      });
    }

    const range = `${taskRun.baseBranch}...${taskRun.taskBranch}`;
    const [diff, numstatRes, statusRes] = await Promise.all([
      worktreeManager.getTaskDiff(taskRun.id, taskRun.baseBranch),
      runGit(project.rootPath, ['diff', '--numstat', '-z', range]),
      runGit(project.rootPath, ['diff', '--name-status', '-z', range]),
    ]);

    const statusByPath = new Map<string, TaskDiffFileDto['status']>();
    const statusTokens = statusRes.stdout.split('\0').filter((t) => t.length > 0);
    for (let i = 0; i < statusTokens.length; ) {
      const statusCode = statusTokens[i]!;
      const letter = statusCode.trim().charAt(0).toUpperCase();
      if ((letter === 'R' || letter === 'C') && i + 2 < statusTokens.length) {
        const newPath = statusTokens[i + 2]!;
        statusByPath.set(newPath, mapGitStatusLetter(statusCode));
        i += 3;
      } else if (i + 1 < statusTokens.length) {
        const filePath = statusTokens[i + 1]!;
        statusByPath.set(filePath, mapGitStatusLetter(statusCode));
        i += 2;
      } else {
        break;
      }
    }

    const files: TaskDiffFileDto[] = [];
    const numTokens = numstatRes.stdout.split('\0');
    for (let i = 0; i < numTokens.length; ) {
      const entry = numTokens[i]!;
      if (!entry) {
        i += 1;
        continue;
      }
      const tabParts = entry.split('\t');
      if (tabParts.length < 3) {
        i += 1;
        continue;
      }
      const addRaw = tabParts[0]!;
      const delRaw = tabParts[1]!;
      let filePath = tabParts.slice(2).join('\t');
      if (filePath === '' && i + 2 < numTokens.length) {
        // Rename/copy format in `--numstat -z`: `<add>\t<del>\t\0<oldPath>\0<newPath>\0`
        filePath = numTokens[i + 2] ?? '';
        i += 3;
      } else {
        i += 1;
      }
      if (!filePath) continue;

      const additions = addRaw === '-' ? 0 : Math.max(0, Number.parseInt(addRaw, 10) || 0);
      const deletions = delRaw === '-' ? 0 : Math.max(0, Number.parseInt(delRaw, 10) || 0);
      files.push({
        path: filePath,
        additions,
        deletions,
        status: statusByPath.get(filePath) ?? 'modified',
      });
    }

    return TaskDiffResponseSchema.parse({
      taskRunId: taskRun.id,
      taskBranch: taskRun.taskBranch,
      baseBranch: taskRun.baseBranch,
      diff,
      files,
    });
  }

  async recoverOnStartup(): Promise<TaskRun[]> {
    return await this.crashRecovery.recoverInterruptedRuns();
  }

  private async ensureTaskBranchOrFail(
    project: ProjectConfig,
    taskRun: TaskRun,
    worktreeManager: WorktreeManager,
  ): Promise<TaskRun | null> {
    try {
      await worktreeManager.ensureTaskBranch(taskRun.id, taskRun.baseBranch);
      return null;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const failedTask =
        this.repos.tasks.updateTaskProgress(taskRun.id, {
          status: 'FAILED',
          workingState: {
            ...taskRun.workingState,
            openBlockers: [...(taskRun.workingState.openBlockers ?? []), msg],
          },
        }) ??
        this.repos.tasks.updateTaskStatus(taskRun.id, 'FAILED') ?? {
          ...taskRun,
          status: 'FAILED' as const,
        };
      this.emit({
        type: 'task_state_changed',
        projectId: project.id,
        taskRun: failedTask,
      });
      const errMsg = this.repos.messages.append({
        threadId: taskRun.threadId,
        taskRunId: taskRun.id,
        senderType: 'system',
        visibility: 'main_chat',
        content: `Failed to prepare workspace branch: ${msg}`,
      });
      this.emit({
        type: 'message_created',
        projectId: project.id,
        threadId: taskRun.threadId,
        message: errMsg,
      });
      return failedTask;
    }
  }

  private emit(event: WsServerEvent): void {
    for (const handler of this.listeners) {
      safeEmitEvent(handler, event);
    }
  }

  private getWorktreeManager(project: ProjectConfig): WorktreeManager {
    let existing = this.worktreeManagers.get(project.id);
    if (!existing) {
      existing = this.worktreeManagerFactory(project.rootPath);
      this.worktreeManagers.set(project.id, existing);
    }
    return existing;
  }

  private getMergeCoordinator(project: ProjectConfig): LocalMergeCoordinator {
    let existing = this.mergeCoordinators.get(project.id);
    if (!existing) {
      existing = this.mergeCoordinatorFactory(this.getWorktreeManager(project), project);
      this.mergeCoordinators.set(project.id, existing);
    }
    return existing;
  }

  private startBackgroundRun(
    taskRunId: string,
    planning?: {
      needsPlanning: true;
      project: ProjectConfig;
      threadId: string;
      userGoal: string;
      localOnly?: boolean;
    },
  ): Promise<TaskRun> {
    const existing = this.activeRuns.get(taskRunId);
    if (existing) {
      return existing;
    }

    if (this.shutdownController.signal.aborted) {
      const currentTask = this.repos.tasks.getTask(taskRunId);
      if (currentTask) {
        return Promise.resolve(currentTask);
      }
      return Promise.reject(new Error(`TaskRun "${taskRunId}" not found`));
    }

    const promise = (async (): Promise<TaskRun> => {
      this.ledgerTracker.seedExisting(taskRunId);

      if (planning?.needsPlanning) {
        const currentTask = this.repos.tasks.getTask(taskRunId);
        if (!currentTask) {
          throw new Error(`TaskRun "${taskRunId}" not found`);
        }
        try {
          await this.managerPlanner.createPlan({
            project: planning.project,
            threadId: planning.threadId,
            taskRun: currentTask,
            userGoal: planning.userGoal,
            ...(planning.localOnly ? { localOnly: true } : {}),
          });
          const running = this.repos.tasks.updateTaskStatus(taskRunId, 'RUNNING');
          if (running) {
            this.emit({
              type: 'task_state_changed',
              projectId: planning.project.id,
              taskRun: running,
            });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const failed = this.repos.tasks.updateTaskStatus(taskRunId, 'FAILED');
          if (failed) {
            this.emit({
              type: 'task_state_changed',
              projectId: planning.project.id,
              taskRun: failed,
            });
          }
          const errMsg = this.repos.messages.append({
            threadId: planning.threadId,
            taskRunId,
            senderType: 'system',
            visibility: 'main_chat',
            content: `Manager planning failed: ${msg}`,
          });
          this.emit({
            type: 'message_created',
            projectId: planning.project.id,
            threadId: planning.threadId,
            message: errMsg,
          });
          return failed ?? currentTask;
        }
      }

      try {
        return await this.scheduler.runTask(taskRunId);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const liveTask = this.repos.tasks.getTask(taskRunId);
        if (liveTask && liveTask.status === 'RUNNING' && !this.shutdownController.signal.aborted) {
          const failed = this.repos.tasks.updateTaskProgress(taskRunId, {
            status: 'FAILED',
            workingState: {
              ...liveTask.workingState,
              openBlockers: [...(liveTask.workingState.openBlockers ?? []), msg],
            },
          });
          if (failed) {
            this.emit({
              type: 'task_state_changed',
              projectId: liveTask.projectId,
              taskRun: failed,
            });
          }
          const errMsg = this.repos.messages.append({
            threadId: liveTask.threadId,
            taskRunId,
            senderType: 'system',
            visibility: 'main_chat',
            content: `Task execution failed unexpectedly: ${msg}`,
          });
          this.emit({
            type: 'message_created',
            projectId: liveTask.projectId,
            threadId: liveTask.threadId,
            message: errMsg,
          });
          return failed ?? liveTask;
        }
        if (liveTask) {
          return liveTask;
        }
        throw error;
      }
    })().finally(() => {
      this.activeRuns.delete(taskRunId);
    });

    this.activeRuns.set(taskRunId, promise);
    return promise;
  }

  private ensureRevisableSubtask(
    projectId: string,
    taskRunId: string,
    preferredSubtaskId: string | null,
  ): string | null {
    const subtasks = this.repos.tasks.listSubtasks(taskRunId);
    if (subtasks.length === 0) {
      return null;
    }
    const target =
      (preferredSubtaskId ? subtasks.find((s) => s.id === preferredSubtaskId) : undefined) ??
      subtasks.find((s) => s.status !== 'COMPLETED') ??
      subtasks[subtasks.length - 1]!;

    if (target.status !== 'READY') {
      const updated = this.repos.tasks.updateSubtask(target.id, { status: 'READY' });
      if (updated) {
        this.emit({
          type: 'subtask_updated',
          projectId,
          subtask: updated,
        });
      }
    }
    return target.id;
  }

  private async executeApprovedSideEffect(
    project: ProjectConfig,
    taskRun: TaskRun,
    approval: ApprovalRequest,
  ): Promise<
    | { outcome: 'APPLIED'; summary: string; approvedEnvPath?: string }
    | { outcome: 'POLICY_DENIED'; error: PolicyDeniedError; reason: string }
    | { outcome: 'MERGE_CONFLICT'; conflictFiles: string[]; targetBranch: string }
    | { outcome: 'FAILED'; summary: string }
  > {
    const { actionKind, payload } = approval;
    const worktreeManager = this.getWorktreeManager(project);
    const mergeCoordinator = this.getMergeCoordinator(project);
    const subtask = approval.subtaskId
      ? this.repos.tasks.getSubtask(approval.subtaskId)
      : null;
    const hasSubtaskWorktree = Boolean(subtask?.worktreePath && existsSync(subtask.worktreePath));
    const execCwd = hasSubtaskWorktree ? subtask!.worktreePath! : project.rootPath;
    const actualBranch =
      (await worktreeManager.getCurrentBranch(execCwd)) ??
      (hasSubtaskWorktree && subtask ? worktreeManager.getSubtaskBranchName(subtask.id) : undefined);

    if (actionKind === 'git_merge') {
      const hasCommand = typeof payload.command === 'string' && payload.command.trim().length > 0;
      const hasTargetBranch =
        typeof payload.targetBranch === 'string' && payload.targetBranch.trim().length > 0;
      const hasSourceBranch =
        typeof payload.sourceBranch === 'string' && payload.sourceBranch.trim().length > 0;

      if (hasCommand && (hasTargetBranch || hasSourceBranch)) {
        return {
          outcome: 'FAILED',
          summary:
            'Invalid git_merge approval payload: cannot mix "command" with "targetBranch" or "sourceBranch".',
        };
      }

      if (!hasCommand) {
        const targetBranch = hasTargetBranch
          ? payload.targetBranch!.trim()
          : taskRun.baseBranch;
        const mergeRes = await mergeCoordinator.applyApprovedMergeToBase(
          taskRun.id,
          targetBranch,
        );
        if (mergeRes.status === 'CONFLICT') {
          return {
            outcome: 'MERGE_CONFLICT',
            conflictFiles: mergeRes.conflictFiles ?? [],
            targetBranch,
          };
        }
        return {
          outcome: 'APPLIED',
          summary: `Approved merge applied to "${targetBranch}" (commit ${mergeRes.commitSha ?? 'HEAD'}).`,
        };
      }
    }

    if (
      actionKind === 'external_mcp' &&
      typeof payload.serverId === 'string' &&
      typeof payload.toolName === 'string'
    ) {
      try {
        const mcpResult = await this.mcpHub.callApprovedTool({
          serverId: payload.serverId,
          projectId: project.id,
          toolName: payload.toolName,
          args:
            payload.args && typeof payload.args === 'object'
              ? (payload.args as Record<string, unknown>)
              : {},
        });
        const summaryText =
          typeof mcpResult === 'string' ? mcpResult : JSON.stringify(mcpResult);
        return {
          outcome: 'APPLIED',
          summary: `Approved MCP tool "${payload.toolName}" executed: ${this.secretRedactor.redact(summaryText).slice(0, 300)}`,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          outcome: 'FAILED',
          summary: `Approved MCP tool "${payload.toolName}" failed: ${msg}`,
        };
      }
    }

    if (actionKind === 'env_access') {
      const envPath =
        payload.args && typeof payload.args === 'object' && typeof payload.args.path === 'string'
          ? payload.args.path
          : undefined;
      if (envPath) {
        return {
          outcome: 'APPLIED',
          approvedEnvPath: envPath,
          summary: `Approved env_access for path "${envPath}".`,
        };
      }
    }

    if (typeof payload.command === 'string' && payload.command.trim().length > 0) {
      const cmd = payload.command.trim();
      const decision = this.policyGate.evaluate({
        kind: 'shell',
        command: cmd,
        worktreeRoot: execCwd,
        currentBranch: actualBranch,
        protectedBranches: project.protectedBranches,
        dbPath: this.dbPath,
      });
      if (decision.verdict === 'DENY') {
        return {
          outcome: 'POLICY_DENIED',
          error: new PolicyDeniedError(decision),
          reason: decision.reason,
        };
      }

      if (actionKind === 'git_push') {
        const { stdout: remotesOut } = await runGit(project.rootPath, ['remote']).catch(() => ({
          stdout: '',
        }));
        if (!remotesOut.trim()) {
          return {
            outcome: 'APPLIED',
            summary: `Approved git_push recorded as applied (no git remote configured for "${cmd}").`,
          };
        }
      }

      try {
        const cmdRes = await runShellCommandDirect(cmd, execCwd);
        const output = this.secretRedactor
          .redact(`${cmdRes.stdout}\n${cmdRes.stderr}`.trim())
          .slice(0, 400);
        if (cmdRes.exitCode !== 0) {
          return {
            outcome: 'FAILED',
            summary: `Approved command "${cmd}" failed with exit code ${cmdRes.exitCode}${output ? `: ${output}` : '.'}`,
          };
        }
        return {
          outcome: 'APPLIED',
          summary: `Approved command "${cmd}" exited with code 0${output ? `: ${output}` : '.'}`,
        };
      } catch (error) {
        return {
          outcome: 'FAILED',
          summary: `Approved command "${cmd}" errored: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    return {
      outcome: 'APPLIED',
      summary: `Approved ${actionKind} action (${approval.id}) applied.`,
    };
  }
}
