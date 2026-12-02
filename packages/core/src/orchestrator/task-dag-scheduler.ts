import type {
  AgentProfile,
  ApprovalRequest,
  ProjectConfig,
  SubtaskNode,
  TaskRun,
  TaskWorkingState,
} from '@myaioffice/shared';
import type { CoreMessage, ToolSet } from 'ai';
import type { Repositories } from '../db/index.js';
import { LOCAL_WORKSPACE_BRANCH, type LocalMergeCoordinator, type WorktreeManager } from '../git/index.js';
import type { LlmGateway, LlmTurnResult } from '../llm/index.js';
import type { McpHub } from '../mcp/index.js';
import type {
  ContextAssembler,
  HybridRrfStore,
  RollingSummarizer,
} from '../memory/index.js';
import type { PolicyGate, SecretRedactor } from '../security/index.js';
import {
  ApprovalRequiredError,
  PolicyDeniedError,
  assembleAgentToolSet,
  type CompleteSubtaskInput,
  type ProposePlanUpdateInput,
  type ReportBlockerInput,
} from '../tools/index.js';
import type { CircuitBreaker } from './circuit-breaker.js';
import type { DiscussionRoom } from './discussion-room.js';
import type { ManagerPlanner } from './manager-planner.js';
import {
  TaskLedgerTracker,
  findExecutableAgentBySlug,
  fitPromptToTokenBudget,
  getPersistedCliSessionId,
  pickFallbackExecutionAgent,
  safeEmitEvent,
  shiftOldestTurnHistoryEntry,
  summarizeToolPayload,
  withPersistedCliSessionId,
  type OrchestratorEventHandler,
} from './shared.js';

export interface TaskDagSchedulerDeps {
  repos: Repositories;
  llmGateway: LlmGateway;
  contextAssembler: ContextAssembler;
  hybridRrfStore: HybridRrfStore;
  rollingSummarizer: RollingSummarizer;
  circuitBreaker: CircuitBreaker;
  discussionRoom: DiscussionRoom;
  managerPlanner: ManagerPlanner;
  policyGate: PolicyGate;
  secretRedactor: SecretRedactor;
  ledgerTracker?: TaskLedgerTracker;
  mcpHub?: McpHub;
  getWorktreeManager: (project: ProjectConfig) => WorktreeManager;
  getMergeCoordinator: (project: ProjectConfig) => LocalMergeCoordinator;
  maxConcurrency?: number;
  streaming?: boolean;
  dbPath?: string;
  shutdownSignal?: AbortSignal;
  onEvent?: OrchestratorEventHandler;
}

const DEFAULT_MAX_CONCURRENCY = 3;
const MAX_UNEXPECTED_ERROR_RETRIES_WHEN_CB_DISABLED = 5;

function buildSubtaskPrompt(
  taskRun: TaskRun,
  subtask: SubtaskNode,
  worktreePath: string,
  subtaskBranch: string,
): string {
  const lines = [
    `Execute assigned subtask "${subtask.title}" inside worktree "${worktreePath}" (branch: ${subtaskBranch}).`,
    `Overall Task Goal: ${taskRun.goal}`,
    `Acceptance Criteria: ${subtask.acceptanceCriteria}`,
  ];

  const ws = taskRun.workingState;
  if (ws.lastRejection && typeof ws.lastRejection === 'object') {
    const rej = ws.lastRejection as { reviewerNote?: string; actionKind?: string };
    lines.push(
      `Previous approval (${rej.actionKind ?? 'action'}) was REJECTED by user: ${rej.reviewerNote ?? 'Revise implementation and re-submit.'}`,
    );
  }
  if (typeof ws.lastUserReply === 'string' && ws.lastUserReply.trim().length > 0) {
    lines.push(`User clarification: ${ws.lastUserReply.trim()}`);
  }
  if (typeof ws.lastApprovedActionSummary === 'string' && ws.lastApprovedActionSummary.trim().length > 0) {
    lines.push(`Approved action outcome: ${ws.lastApprovedActionSummary.trim()}`);
  }

  lines.push(
    'Verify your work inside the worktree and call complete_subtask when done (or report_blocker if user input is needed).',
  );
  return lines.join('\n');
}

function wrapToolSetWithTrace(
  toolSet: ToolSet,
  emitTrace: (toolName: string, status: 'started' | 'completed' | 'failed' | 'approval_required' | 'denied', summary: string) => void,
): ToolSet {
  const wrapped: ToolSet = {};
  for (const [name, entry] of Object.entries(toolSet)) {
    const toolObj = entry as unknown as {
      execute?: (args: unknown, opts: unknown) => Promise<unknown>;
    };
    if (typeof toolObj.execute !== 'function') {
      wrapped[name] = entry;
      continue;
    }
    const origExecute = toolObj.execute;
    wrapped[name] = {
      ...entry,
      execute: async (args: unknown, opts: unknown) => {
        emitTrace(name, 'started', summarizeToolPayload(name, args));
        try {
          const result = await origExecute(args, opts);
          emitTrace(name, 'completed', summarizeToolPayload(name, result));
          return result;
        } catch (error) {
          if (error instanceof ApprovalRequiredError) {
            emitTrace(name, 'approval_required', error.message);
          } else if (error instanceof PolicyDeniedError) {
            emitTrace(name, 'denied', error.message);
          } else {
            emitTrace(
              name,
              'failed',
              error instanceof Error ? error.message : String(error),
            );
          }
          throw error;
        }
      },
    } as ToolSet[string];
  }
  return wrapped;
}

/**
 * Executes dependency-ready subtasks in parallel (bounded by `maxConcurrency`),
 * enforcing CircuitBreaker checks, live AgentProfile hot-swaps, PolicyGate approvals,
 * DiscussionRoom queries, and LocalMergeCoordinator isolation.
 */
export class TaskDagScheduler {
  private readonly repos: Repositories;
  private readonly llmGateway: LlmGateway;
  private readonly contextAssembler: ContextAssembler;
  private readonly hybridRrfStore: HybridRrfStore;
  private readonly rollingSummarizer: RollingSummarizer;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly discussionRoom: DiscussionRoom;
  private readonly managerPlanner: ManagerPlanner;
  private readonly policyGate: PolicyGate;
  private readonly secretRedactor: SecretRedactor;
  private readonly ledgerTracker: TaskLedgerTracker;
  private readonly mcpHub?: McpHub;
  private readonly getWorktreeManager: (project: ProjectConfig) => WorktreeManager;
  private readonly getMergeCoordinator: (project: ProjectConfig) => LocalMergeCoordinator;
  private readonly maxConcurrency: number;
  private readonly streaming: boolean;
  private readonly dbPath?: string;
  private readonly shutdownSignal?: AbortSignal;
  private readonly onEvent?: OrchestratorEventHandler;

  constructor(deps: TaskDagSchedulerDeps) {
    this.repos = deps.repos;
    this.llmGateway = deps.llmGateway;
    this.contextAssembler = deps.contextAssembler;
    this.hybridRrfStore = deps.hybridRrfStore;
    this.rollingSummarizer = deps.rollingSummarizer;
    this.circuitBreaker = deps.circuitBreaker;
    this.discussionRoom = deps.discussionRoom;
    this.managerPlanner = deps.managerPlanner;
    this.policyGate = deps.policyGate;
    this.secretRedactor = deps.secretRedactor;
    this.ledgerTracker =
      deps.ledgerTracker ?? new TaskLedgerTracker(deps.repos, deps.onEvent);
    this.mcpHub = deps.mcpHub;
    this.getWorktreeManager = deps.getWorktreeManager;
    this.getMergeCoordinator = deps.getMergeCoordinator;
    this.maxConcurrency = Math.max(1, deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.streaming = deps.streaming ?? false;
    this.dbPath = deps.dbPath;
    this.shutdownSignal = deps.shutdownSignal;
    this.onEvent = deps.onEvent;
  }

  private isShuttingDown(): boolean {
    return this.shutdownSignal?.aborted ?? false;
  }

  async runTask(taskRunId: string): Promise<TaskRun> {
    const initialTask = this.repos.tasks.getTask(taskRunId);
    if (!initialTask) {
      throw new Error(`TaskRun "${taskRunId}" not found`);
    }
    const project = this.repos.projects.getById(initialTask.projectId);
    if (!project) {
      throw new Error(`Project "${initialTask.projectId}" not found for TaskRun "${taskRunId}"`);
    }

    if (initialTask.status !== 'RUNNING') {
      return initialTask;
    }

    this.ledgerTracker.seedExisting(taskRunId);

    const worktreeManager = this.getWorktreeManager(project);
    await worktreeManager.ensureTaskBranch(initialTask.id, initialTask.baseBranch);

    const inFlight = new Map<string, Promise<void>>();

    while (true) {
      if (this.isShuttingDown()) {
        break;
      }

      const liveTask = this.repos.tasks.getTask(taskRunId);
      if (!liveTask || liveTask.status !== 'RUNNING') {
        break;
      }

      const subtasks = this.repos.tasks.listSubtasks(taskRunId);
      const completedIds = new Set(
        subtasks.filter((s) => s.status === 'COMPLETED').map((s) => s.id),
      );

      // Promote PENDING subtasks whose dependencies are all COMPLETED to READY
      for (const sub of subtasks) {
        if (
          sub.status === 'PENDING' &&
          sub.dependsOnIds.every((depId) => completedIds.has(depId))
        ) {
          const promoted = this.repos.tasks.updateSubtask(sub.id, { status: 'READY' });
          if (promoted) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: promoted,
            });
          }
        }
      }

      const refreshedSubtasks = this.repos.tasks.listSubtasks(taskRunId);
      const readyQueue = refreshedSubtasks.filter(
        (s) =>
          (s.status === 'READY' ||
            (s.status === 'PENDING' && s.dependsOnIds.every((d) => completedIds.has(d)))) &&
          !inFlight.has(s.id),
      );

      // Direct workspace mode shares project.rootPath across subtasks, so serialize execution.
      const effectiveConcurrency =
        liveTask.taskBranch === LOCAL_WORKSPACE_BRANCH ? 1 : this.maxConcurrency;

      while (inFlight.size < effectiveConcurrency && readyQueue.length > 0) {
        const nextSub = readyQueue.shift()!;
        const promise = this.executeSubtask(project, taskRunId, nextSub.id).finally(() => {
          inFlight.delete(nextSub.id);
        });
        inFlight.set(nextSub.id, promise);
      }

      if (inFlight.size === 0) {
        break;
      }

      await Promise.race(inFlight.values());
    }

    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight.values());
    }

    return await this.finalizeTaskState(project, taskRunId);
  }

  private updateWorkingStateSync(
    taskRunId: string,
    mutator: (prev: TaskWorkingState) => TaskWorkingState,
    emitEvent: boolean = true,
  ): TaskRun | null {
    const current = this.repos.tasks.getTask(taskRunId);
    if (!current) {
      return null;
    }
    const nextState = mutator(current.workingState);
    const updated = this.repos.tasks.updateTaskProgress(taskRunId, {
      workingState: nextState,
    });
    if (updated && emitEvent) {
      safeEmitEvent(this.onEvent, {
        type: 'task_state_changed',
        projectId: updated.projectId,
        taskRun: updated,
      });
    }
    return updated;
  }

  private transitionTaskStatusIfRunning(
    taskRunId: string,
    nextStatus: 'APPROVAL_REQUIRED' | 'BLOCKED_ON_USER' | 'CIRCUIT_BROKEN' | 'COMPLETED' | 'FAILED',
    workingStateMutator?: (prev: TaskWorkingState) => TaskWorkingState,
  ): TaskRun | null {
    const live = this.repos.tasks.getTask(taskRunId);
    if (!live || live.status !== 'RUNNING') {
      return null;
    }
    const updated = this.repos.tasks.updateTaskProgress(taskRunId, {
      status: nextStatus,
      ...(workingStateMutator ? { workingState: workingStateMutator(live.workingState) } : {}),
    });
    if (updated) {
      safeEmitEvent(this.onEvent, {
        type: 'task_state_changed',
        projectId: updated.projectId,
        taskRun: updated,
      });
    }
    return updated;
  }

  private appendMainChatMessage(
    project: ProjectConfig,
    threadId: string,
    taskRunId: string,
    senderType: 'agent' | 'system',
    senderAgentId: string | null,
    content: string,
    subtaskId: string | null = null,
  ): void {
    const message = this.repos.messages.append({
      threadId,
      taskRunId,
      subtaskId,
      senderType,
      senderAgentId,
      visibility: 'main_chat',
      content,
    });
    safeEmitEvent(this.onEvent, {
      type: 'message_created',
      projectId: project.id,
      threadId,
      message,
    });
  }

  private syncNewLedgerEntriesToTask(
    project: ProjectConfig,
    taskRunId: string,
  ): void {
    this.ledgerTracker.syncUnaccountedEntries(project.id, taskRunId, true);
  }

  private async runSingleTurn(
    project: ProjectConfig,
    taskRun: TaskRun,
    subtask: SubtaskNode,
    agent: AgentProfile,
    systemMessages: ReturnType<ContextAssembler['assemble']> extends Promise<infer R>
      ? R extends { systemMessagesForLlm: infer S }
        ? S
        : never
      : never,
    messages: CoreMessage[],
    tools: ToolSet,
  ): Promise<LlmTurnResult> {
    const cliSessionKey = `${taskRun.id}:${subtask.id}:${agent.id}`;
    const existingCliSessionId = getPersistedCliSessionId(taskRun.workingState, cliSessionKey);
    const worktreePath = subtask.worktreePath ?? undefined;
    const onCliSessionId = (key: string, sessionId: string) => {
      this.updateWorkingStateSync(
        taskRun.id,
        (prev) => withPersistedCliSessionId(prev, key, sessionId),
        false,
      );
    };

    if (!this.streaming) {
      return await this.llmGateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        taskRunId: taskRun.id,
        cliSessionKey,
        ...(worktreePath ? { worktreePath } : {}),
        ...(existingCliSessionId ? { cliSessionId: existingCliSessionId } : {}),
        onCliSessionId,
        systemMessages,
        messages,
        tools,
        maxSteps: 1,
        ...(this.shutdownSignal ? { abortSignal: this.shutdownSignal } : {}),
      });
    }

    let finalResult: LlmTurnResult | null = null;
    for await (const ev of this.llmGateway.streamTurn({
      agentId: agent.id,
      projectId: project.id,
      taskRunId: taskRun.id,
      cliSessionKey,
      ...(worktreePath ? { worktreePath } : {}),
      ...(existingCliSessionId ? { cliSessionId: existingCliSessionId } : {}),
      onCliSessionId,
      systemMessages,
      messages,
      tools,
      maxSteps: 1,
      ...(this.shutdownSignal ? { abortSignal: this.shutdownSignal } : {}),
    })) {
      if (ev.type === 'text-delta') {
        safeEmitEvent(this.onEvent, {
          type: 'token_delta',
          projectId: project.id,
          threadId: taskRun.threadId,
          taskRunId: taskRun.id,
          subtaskId: subtask.id,
          agentId: agent.id,
          delta: ev.textDelta,
        });
      } else if (ev.type === 'error') {
        throw ev.error;
      } else if (ev.type === 'finish') {
        finalResult = ev.result;
      }
    }

    if (!finalResult) {
      throw new Error('Streamed LLM turn ended without finish result');
    }
    return finalResult;
  }

  private async executeSubtask(
    project: ProjectConfig,
    taskRunId: string,
    subtaskId: string,
  ): Promise<void> {
    const worktreeManager = this.getWorktreeManager(project);
    const mergeCoordinator = this.getMergeCoordinator(project);
    let acquiredWorktreePath: string | null = null;

    try {
      const wt = await worktreeManager.acquireWorktree(taskRunId, subtaskId);
      acquiredWorktreePath = wt.worktreePath;

      const runningSub = this.repos.tasks.updateSubtask(subtaskId, {
        status: 'RUNNING',
        worktreePath: wt.worktreePath,
      });
      if (!runningSub) {
        await worktreeManager.releaseWorktree(subtaskId, { deleteBranch: false }).catch(() => {});
        return;
      }
      safeEmitEvent(this.onEvent, {
        type: 'subtask_updated',
        projectId: project.id,
        subtask: runningSub,
      });

      const turnHistory: CoreMessage[] = [];
      let consecutiveUnexpectedErrors = 0;

      while (true) {
        if (this.isShuttingDown()) {
          const pausedSub = this.repos.tasks.updateSubtask(subtaskId, { status: 'READY' });
          if (pausedSub) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: pausedSub,
            });
          }
          return;
        }

        const liveTask = this.repos.tasks.getTask(taskRunId);
        const liveSubtask = this.repos.tasks.getSubtask(subtaskId);
        if (!liveTask || !liveSubtask) {
          return;
        }

        if (liveTask.status !== 'RUNNING') {
          const pausedSub = this.repos.tasks.updateSubtask(subtaskId, { status: 'READY' });
          if (pausedSub) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: pausedSub,
            });
          }
          return;
        }

        // Re-read AgentProfile every turn so live model/provider/tool hot-swaps apply immediately!
        const liveAgent = this.repos.agents.getById(liveSubtask.assignedAgentId);
        if (!liveAgent || !liveAgent.isActive) {
          const failedSub = this.repos.tasks.updateSubtask(subtaskId, {
            status: 'FAILED',
            resultSummary: `Assigned agent "${liveSubtask.assignedAgentId}" is missing or inactive`,
          });
          if (failedSub) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: failedSub,
            });
          }
          return;
        }

        const preTurnCheck = this.circuitBreaker.evaluatePreTurn(liveTask);
        if (preTurnCheck.tripped) {
          const readySub = this.repos.tasks.updateSubtask(subtaskId, { status: 'READY' });
          if (readySub) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: readySub,
            });
          }
          const brokenTask = this.transitionTaskStatusIfRunning(
            taskRunId,
            'CIRCUIT_BROKEN',
            (prev) => ({
              ...prev,
              openBlockers: [...(prev.openBlockers ?? []), preTurnCheck.message],
            }),
          );
          if (brokenTask) {
            this.appendMainChatMessage(
              project,
              liveTask.threadId,
              liveTask.id,
              'system',
              null,
              `Circuit breaker tripped: ${preTurnCheck.message}`,
              subtaskId,
            );
          }
          return;
        }

        const assembled = await this.contextAssembler.assemble({
          projectId: project.id,
          agent: liveAgent,
          threadId: liveTask.threadId,
          taskRun: liveTask,
          currentQuery: buildSubtaskPrompt(liveTask, liveSubtask, wt.worktreePath, wt.subtaskBranch),
        });

        // Keep local turn history bounded while never separating an assistant tool-call from its tool-result.
        while (turnHistory.length > 24) {
          shiftOldestTurnHistoryEntry(turnHistory);
        }

        const budgeted = fitPromptToTokenBudget({
          systemMessages: assembled.systemMessagesForLlm,
          chatMessages: assembled.chatMessagesForLlm,
          turnHistory,
          maxContextTokens: liveAgent.maxContextTokens,
        });

        let blockerReport: ReportBlockerInput | null = null;
        let completeReport: CompleteSubtaskInput | null = null;
        let discussionTripped = false;

        const approvedPaths = Array.isArray(liveTask.workingState.approvedEnvPaths)
          ? liveTask.workingState.approvedEnvPaths.filter((p): p is string => typeof p === 'string')
          : undefined;

        const baseTools = await assembleAgentToolSet({
          agent: liveAgent,
          project,
          taskRunId: liveTask.id,
          subtaskId: liveSubtask.id,
          worktreePath: wt.worktreePath,
          currentBranch: wt.subtaskBranch,
          dbPath: this.dbPath,
          policyGate: this.policyGate,
          approvalRepo: this.repos.approvals,
          secretRedactor: this.secretRedactor,
          mcpHub: this.mcpHub,
          approvedPaths,
          onApprovalCreated: (approval: ApprovalRequest) => {
            safeEmitEvent(this.onEvent, {
              type: 'approval_created',
              projectId: project.id,
              approval,
            });
          },
          commCallbacks: {
            askAgent: async (input) => {
              const res = await this.discussionRoom.askAgent({
                project,
                taskRun: liveTask,
                fromAgent: liveAgent,
                fromSubtaskId: liveSubtask.id,
                targetAgentSlug: input.targetAgentSlug,
                question: input.question,
                context: input.context,
                worktreePath: wt.worktreePath,
              });
              if (res.limitReached) {
                discussionTripped = true;
              }
              return res;
            },
            reportBlocker: (input) => {
              blockerReport = input;
              return { acknowledged: true, status: 'BLOCKED_ON_USER' };
            },
            completeSubtask: (input) => {
              completeReport = input;
              return { recorded: true, testsPassed: input.testsPassed };
            },
            proposePlanUpdate: async (input) =>
              this.handlePlanUpdate(project, liveTask, input, liveAgent),
          },
        });

        const wrappedTools = wrapToolSetWithTrace(baseTools, (toolName, status, summary) => {
          safeEmitEvent(this.onEvent, {
            type: 'tool_trace',
            projectId: project.id,
            threadId: liveTask.threadId,
            taskRunId: liveTask.id,
            subtaskId: liveSubtask.id,
            agentId: liveAgent.id,
            toolName,
            status,
            summary,
            createdAt: Date.now(),
          });
        });

        let turnResult: LlmTurnResult;
        try {
          turnResult = await this.runSingleTurn(
            project,
            liveTask,
            liveSubtask,
            liveAgent,
            budgeted.systemMessages,
            budgeted.messages,
            wrappedTools,
          );
        } catch (error) {
          this.syncNewLedgerEntriesToTask(project, liveTask.id);

          if (error instanceof ApprovalRequiredError) {
            const pausedSub = this.repos.tasks.updateSubtask(subtaskId, {
              status: 'READY',
              worktreePath: wt.worktreePath,
            });
            if (pausedSub) {
              safeEmitEvent(this.onEvent, {
                type: 'subtask_updated',
                projectId: project.id,
                subtask: pausedSub,
              });
            }

            const pausedTask = this.transitionTaskStatusIfRunning(
              liveTask.id,
              'APPROVAL_REQUIRED',
              (prev) => ({
                ...prev,
                pendingApprovalId: error.approvalRequest.id,
                pendingSubtaskId: liveSubtask.id,
              }),
            );
            if (pausedTask) {
              this.appendMainChatMessage(
                project,
                liveTask.threadId,
                liveTask.id,
                'system',
                null,
                `Approval required (${error.approvalRequest.actionKind}): ${error.approvalRequest.payload.reason ?? error.message}`,
                liveSubtask.id,
              );
            }
            return;
          }

          if (this.isShuttingDown()) {
            const pausedSub = this.repos.tasks.updateSubtask(subtaskId, { status: 'READY' });
            if (pausedSub) {
              safeEmitEvent(this.onEvent, {
                type: 'subtask_updated',
                projectId: project.id,
                subtask: pausedSub,
              });
            }
            return;
          }

          const errMsg = error instanceof Error ? error.message : String(error);
          const currentTaskForCb = this.repos.tasks.getTask(liveTask.id) ?? liveTask;
          const cbFailure = this.circuitBreaker.recordTestOrTurnFailure(
            subtaskId,
            errMsg,
            currentTaskForCb.cbConfig,
          );
          const updatedSubAfterFail = this.repos.tasks.getSubtask(subtaskId);
          if (updatedSubAfterFail) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: updatedSubAfterFail,
            });
          }

          if (cbFailure.tripped) {
            const readySub = this.repos.tasks.updateSubtask(subtaskId, { status: 'READY' });
            if (readySub) {
              safeEmitEvent(this.onEvent, {
                type: 'subtask_updated',
                projectId: project.id,
                subtask: readySub,
              });
            }
            const broken = this.transitionTaskStatusIfRunning(liveTask.id, 'CIRCUIT_BROKEN');
            if (broken) {
              this.appendMainChatMessage(
                project,
                liveTask.threadId,
                liveTask.id,
                'system',
                null,
                `Circuit breaker tripped after ${cbFailure.identicalFailureCount} identical failures: ${errMsg}`,
                subtaskId,
              );
            }
            return;
          }

          if (error instanceof PolicyDeniedError) {
            consecutiveUnexpectedErrors = 0;
            turnHistory.push({
              role: 'user',
              content: `PolicyGate denied your last tool call: ${errMsg}. Use an allowed approach inside your assigned worktree.`,
            });
            continue;
          }

          consecutiveUnexpectedErrors += 1;
          if (
            currentTaskForCb.cbConfig.mode === 'disabled' &&
            consecutiveUnexpectedErrors >= MAX_UNEXPECTED_ERROR_RETRIES_WHEN_CB_DISABLED
          ) {
            const failedSub = this.repos.tasks.updateSubtask(subtaskId, {
              status: 'FAILED',
              resultSummary: errMsg,
            });
            if (failedSub) {
              safeEmitEvent(this.onEvent, {
                type: 'subtask_updated',
                projectId: project.id,
                subtask: failedSub,
              });
            }
            this.transitionTaskStatusIfRunning(liveTask.id, 'FAILED');
            return;
          }

          turnHistory.push({
            role: 'user',
            content: `Runtime error encountered: ${errMsg}. Recover and try again.`,
          });
          continue;
        }

        consecutiveUnexpectedErrors = 0;

        // Update TaskRun progress & emit cost_updated (and token_delta in non-streaming mode)
        this.ledgerTracker.accountEntry(project.id, liveTask.id, turnResult.ledgerEntry, true);
        if (!this.streaming && turnResult.text.trim().length > 0) {
          safeEmitEvent(this.onEvent, {
            type: 'token_delta',
            projectId: project.id,
            threadId: liveTask.threadId,
            taskRunId: liveTask.id,
            subtaskId: liveSubtask.id,
            agentId: liveAgent.id,
            delta: turnResult.text,
          });
        }

        if (discussionTripped || this.repos.tasks.getTask(liveTask.id)?.status === 'CIRCUIT_BROKEN') {
          const readySub = this.repos.tasks.updateSubtask(subtaskId, { status: 'READY' });
          if (readySub) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: readySub,
            });
          }
          return;
        }

        const capturedBlocker = blockerReport as ReportBlockerInput | null;
        if (capturedBlocker) {
          const blockedSub = this.repos.tasks.updateSubtask(subtaskId, {
            status: 'BLOCKED',
            worktreePath: wt.worktreePath,
          });
          if (blockedSub) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: blockedSub,
            });
          }
          const blockedTask = this.transitionTaskStatusIfRunning(
            liveTask.id,
            'BLOCKED_ON_USER',
            (prev) => ({
              ...prev,
              openBlockers: [...(prev.openBlockers ?? []), capturedBlocker.questionForUser],
            }),
          );
          if (blockedTask) {
            this.appendMainChatMessage(
              project,
              liveTask.threadId,
              liveTask.id,
              'agent',
              liveAgent.id,
              `${capturedBlocker.reason}\n\nQuestion: ${capturedBlocker.questionForUser}`,
              liveSubtask.id,
            );
          }
          return;
        }

        const capturedComplete = completeReport as CompleteSubtaskInput | null;
        if (capturedComplete) {
          if (!capturedComplete.testsPassed) {
            const latestTask = this.repos.tasks.getTask(liveTask.id) ?? liveTask;
            const failureText =
              capturedComplete.testOutputSummary.trim() || capturedComplete.summary;
            const cbOutcome = this.circuitBreaker.recordTestOrTurnFailure(
              subtaskId,
              failureText,
              latestTask.cbConfig,
            );
            this.updateWorkingStateSync(
              liveTask.id,
              (prev) => ({
                ...prev,
                lastTestStatus: `FAILED: ${capturedComplete.summary}`,
              }),
              false,
            );

            const updatedSub = this.repos.tasks.getSubtask(subtaskId);
            if (updatedSub) {
              safeEmitEvent(this.onEvent, {
                type: 'subtask_updated',
                projectId: project.id,
                subtask: updatedSub,
              });
            }

            if (cbOutcome.tripped) {
              const readySub = this.repos.tasks.updateSubtask(subtaskId, { status: 'READY' });
              if (readySub) {
                safeEmitEvent(this.onEvent, {
                  type: 'subtask_updated',
                  projectId: project.id,
                  subtask: readySub,
                });
              }
              const brokenTask = this.transitionTaskStatusIfRunning(
                liveTask.id,
                'CIRCUIT_BROKEN',
                (prev) => ({
                  ...prev,
                  openBlockers: [
                    ...(prev.openBlockers ?? []),
                    `Identical test failure repeated ${cbOutcome.identicalFailureCount} times`,
                  ],
                }),
              );
              if (brokenTask) {
                this.appendMainChatMessage(
                  project,
                  liveTask.threadId,
                  liveTask.id,
                  'system',
                  null,
                  `Circuit breaker tripped after ${cbOutcome.identicalFailureCount} identical test failures: ${failureText}`,
                  subtaskId,
                );
              }
              return;
            }

            this.appendTurnResultToHistory(turnHistory, turnResult);
            turnHistory.push({
              role: 'user',
              content: `Verification failed (attempt ${cbOutcome.identicalFailureCount}): ${failureText}. Fix the root cause and re-run tests before calling complete_subtask.`,
            });
            continue;
          }

          // testsPassed === true -> merge subtask worktree branch into ai-office/task-<id>
          await this.completeAndMergeSubtask(
            project,
            liveTask.id,
            liveSubtask,
            capturedComplete.summary,
            capturedComplete.testOutputSummary || 'PASSED',
            worktreeManager,
            mergeCoordinator,
          );
          return;
        }

        // No complete_subtask / report_blocker called yet
        if (turnResult.toolCalls.length === 0 && turnResult.finishReason === 'stop') {
          const cleanSummary =
            turnResult.text.trim() || `Subtask "${liveSubtask.title}" completed cleanly.`;
          await this.completeAndMergeSubtask(
            project,
            liveTask.id,
            liveSubtask,
            cleanSummary,
            'COMPLETED',
            worktreeManager,
            mergeCoordinator,
          );
          return;
        }

        this.appendTurnResultToHistory(turnHistory, turnResult);
      }
    } catch (error) {
      const currentSub = this.repos.tasks.getSubtask(subtaskId);
      if (currentSub?.status === 'COMPLETED') {
        return;
      }

      if (this.isShuttingDown()) {
        if (currentSub && currentSub.status !== 'READY') {
          const pausedSub = this.repos.tasks.updateSubtask(subtaskId, { status: 'READY' });
          if (pausedSub) {
            safeEmitEvent(this.onEvent, {
              type: 'subtask_updated',
              projectId: project.id,
              subtask: pausedSub,
            });
          }
        }
        return;
      }

      if (acquiredWorktreePath || currentSub?.worktreePath) {
        await worktreeManager.releaseWorktree(subtaskId, { deleteBranch: false }).catch(() => {});
      }

      if (currentSub && currentSub.status !== 'BLOCKED') {
        const errMsg = error instanceof Error ? error.message : String(error);
        const failedSub = this.repos.tasks.updateSubtask(subtaskId, {
          status: 'FAILED',
          worktreePath: null,
          resultSummary: `Subtask execution failed: ${errMsg}`,
        });
        if (failedSub) {
          safeEmitEvent(this.onEvent, {
            type: 'subtask_updated',
            projectId: project.id,
            subtask: failedSub,
          });
        }
      }
    }
  }

  private appendTurnResultToHistory(
    turnHistory: CoreMessage[],
    turnResult: LlmTurnResult,
  ): void {
    const assistantParts: Array<
      | { type: 'text'; text: string }
      | { type: 'tool-call'; toolCallId: string; toolName: string; args: unknown }
    > = [];

    if (turnResult.text.trim().length > 0) {
      assistantParts.push({ type: 'text', text: turnResult.text });
    }
    for (const tc of turnResult.toolCalls) {
      assistantParts.push({
        type: 'tool-call',
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        args: tc.args,
      });
    }
    if (assistantParts.length > 0) {
      turnHistory.push({ role: 'assistant', content: assistantParts });
    }

    if (turnResult.toolResults.length > 0) {
      turnHistory.push({
        role: 'tool',
        content: turnResult.toolResults.map((tr) => ({
          type: 'tool-result' as const,
          toolCallId: tr.toolCallId,
          toolName: tr.toolName,
          result: tr.result,
        })),
      });
    }
  }

  private async completeAndMergeSubtask(
    project: ProjectConfig,
    taskRunId: string,
    subtask: SubtaskNode,
    summary: string,
    testStatus: string,
    worktreeManager: WorktreeManager,
    mergeCoordinator: LocalMergeCoordinator,
  ): Promise<void> {
    const mergeOutcome = await mergeCoordinator.mergeSubtaskToTaskBranch(
      taskRunId,
      subtask.id,
      `ai-office: ${subtask.title}`,
    );

    if (mergeOutcome.status === 'CONFLICT') {
      const conflictingBranchName = worktreeManager.getSubtaskBranchName(subtask.id);
      await worktreeManager.releaseWorktree(subtask.id, { deleteBranch: false });

      const blockedSub = this.repos.tasks.updateSubtask(subtask.id, {
        status: 'BLOCKED',
        worktreePath: null,
        resultSummary: `Merge conflict on: ${mergeOutcome.conflictFiles.join(', ')}`,
      });
      if (blockedSub) {
        safeEmitEvent(this.onEvent, {
          type: 'subtask_updated',
          projectId: project.id,
          subtask: blockedSub,
        });
      }

      const currentTask = this.repos.tasks.getTask(taskRunId);
      if (currentTask) {
        const conflictSubtask = await this.managerPlanner.createMergeConflictSubtask({
          taskRun: currentTask,
          conflictFiles: mergeOutcome.conflictFiles,
          conflictingSubtaskTitle: subtask.title,
          conflictingSubtaskId: subtask.id,
          conflictingBranchName,
          preferredAgentId: subtask.assignedAgentId,
        });

        this.updateWorkingStateSync(taskRunId, (prev) => {
          const existingMap =
            prev.conflictResolutions && typeof prev.conflictResolutions === 'object'
              ? (prev.conflictResolutions as Record<string, string>)
              : {};
          return {
            ...prev,
            conflictResolutions: {
              ...existingMap,
              [conflictSubtask.id]: subtask.id,
            },
          };
        });
      }
      return;
    }

    await worktreeManager.releaseWorktree(subtask.id, { deleteBranch: true });

    const completedSub = this.repos.tasks.updateSubtask(subtask.id, {
      status: 'COMPLETED',
      worktreePath: null,
      lastErrorHash: null,
      identicalFailureCount: 0,
      resultSummary: summary,
    });
    if (completedSub) {
      safeEmitEvent(this.onEvent, {
        type: 'subtask_updated',
        projectId: project.id,
        subtask: completedSub,
      });
    }

    // If this subtask resolved one or more prior conflicting subtasks (multi-hop chain), mark all superseded ancestors COMPLETED too.
    const latestTask = this.repos.tasks.getTask(taskRunId);
    const conflictMap =
      latestTask?.workingState.conflictResolutions &&
      typeof latestTask.workingState.conflictResolutions === 'object'
        ? (latestTask.workingState.conflictResolutions as Record<string, string>)
        : null;
    if (conflictMap) {
      const visited = new Set<string>([subtask.id]);
      let ancestorId = conflictMap[subtask.id];
      while (ancestorId && !visited.has(ancestorId)) {
        visited.add(ancestorId);
        await worktreeManager.releaseWorktree(ancestorId, { deleteBranch: true }).catch(() => {});
        const resolvedPrior = this.repos.tasks.updateSubtask(ancestorId, {
          status: 'COMPLETED',
          worktreePath: null,
          resultSummary: `Conflict resolved via ${subtask.title}`,
        });
        if (resolvedPrior) {
          safeEmitEvent(this.onEvent, {
            type: 'subtask_updated',
            projectId: project.id,
            subtask: resolvedPrior,
          });
        }
        ancestorId = conflictMap[ancestorId];
      }
    }

    const mergedFiles = mergeOutcome.status === 'MERGED' ? mergeOutcome.changedFiles : [];
    this.updateWorkingStateSync(taskRunId, (prev) => {
      const prevFiles = Array.isArray(prev.changedFiles) ? prev.changedFiles : [];
      const nextFiles = [...new Set([...prevFiles, ...mergedFiles])];
      const prevDecisions = Array.isArray(prev.decisions) ? prev.decisions : [];
      return {
        ...prev,
        changedFiles: nextFiles,
        decisions: [...prevDecisions, `${subtask.title}: ${summary}`],
        lastTestStatus: testStatus,
      };
    });

    try {
      await this.hybridRrfStore.ingestMemory({
        projectId: project.id,
        sourceType: 'task_summary',
        sourceRefId: taskRunId,
        content: `Subtask "${subtask.title}" completed: ${summary}`,
      });
    } catch {
      // Non-fatal: subtask merge and COMPLETED state are already persisted.
    }
  }

  private handlePlanUpdate(
    project: ProjectConfig,
    taskRun: TaskRun,
    input: ProposePlanUpdateInput,
    proposingAgent: AgentProfile,
  ): { addedSubtaskIds: string[] } {
    const activeAgents = this.repos.agents.listForProject(project.id, { activeOnly: true });
    const fallback = pickFallbackExecutionAgent(activeAgents, proposingAgent.id);
    const existingSubtasks = this.repos.tasks.listSubtasks(taskRun.id);
    const titleToId = new Map(existingSubtasks.map((s) => [s.title, s.id]));
    const addedSubtaskIds: string[] = [];

    for (const draft of input.proposedSubtasks) {
      const assignee =
        findExecutableAgentBySlug(activeAgents, draft.assignedAgentSlug) ?? fallback;
      if (!assignee) {
        continue;
      }
      const dependsOnIds = (draft.dependsOnTitles ?? [])
        .map((title) => titleToId.get(title))
        .filter((id): id is string => Boolean(id));
      const created = this.repos.tasks.createSubtask({
        taskRunId: taskRun.id,
        assignedAgentId: assignee.id,
        title: draft.title,
        acceptanceCriteria: draft.acceptanceCriteria,
        dependsOnIds,
        status: dependsOnIds.length === 0 ? 'READY' : 'PENDING',
      });
      titleToId.set(created.title, created.id);
      addedSubtaskIds.push(created.id);
      safeEmitEvent(this.onEvent, {
        type: 'subtask_updated',
        projectId: project.id,
        subtask: created,
      });
    }

    this.updateWorkingStateSync(taskRun.id, (prev) => ({
      ...prev,
      decisions: [...(prev.decisions ?? []), `Plan updated: ${input.reason}`],
    }));

    return { addedSubtaskIds };
  }

  private async finalizeTaskState(
    project: ProjectConfig,
    taskRunId: string,
  ): Promise<TaskRun> {
    const liveTask = this.repos.tasks.getTask(taskRunId);
    if (!liveTask) {
      throw new Error(`TaskRun "${taskRunId}" not found`);
    }

    if (liveTask.status !== 'RUNNING' || this.isShuttingDown()) {
      return liveTask;
    }

    const subtasks = this.repos.tasks.listSubtasks(taskRunId);
    const allCompleted =
      subtasks.length > 0 && subtasks.every((s) => s.status === 'COMPLETED');

    if (allCompleted) {
      const summaries = subtasks
        .map((s) => `- **${s.title}**: ${s.resultSummary ?? 'Completed'}`)
        .join('\n');
      const changedFiles = liveTask.workingState.changedFiles ?? [];
      const filesLine =
        changedFiles.length > 0 ? `\n\nChanged files on \`${liveTask.taskBranch}\`: ${changedFiles.join(', ')}` : '';
      const completionText = `Task completed on branch \`${liveTask.taskBranch}\`.\n\n${summaries}${filesLine}`;

      const completedTask = this.transitionTaskStatusIfRunning(taskRunId, 'COMPLETED');
      if (!completedTask) {
        return this.repos.tasks.getTask(taskRunId) ?? liveTask;
      }

      const manager = this.repos.agents
        .listForProject(project.id, { activeOnly: true })
        .find((a) => a.roleKind === 'manager');

      this.appendMainChatMessage(
        project,
        completedTask.threadId,
        completedTask.id,
        manager ? 'agent' : 'system',
        manager?.id ?? null,
        completionText,
      );

      await this.hybridRrfStore.ingestMemory({
        projectId: project.id,
        sourceType: 'task_summary',
        sourceRefId: completedTask.id,
        content: `Goal: ${completedTask.goal}\n${completionText}`,
      });

      await this.rollingSummarizer.maybeSummarizeThread(completedTask.threadId);
      return completedTask;
    }

    const failedTask = this.transitionTaskStatusIfRunning(taskRunId, 'FAILED');
    if (!failedTask) {
      return this.repos.tasks.getTask(taskRunId) ?? liveTask;
    }
    this.appendMainChatMessage(
      project,
      failedTask.threadId,
      failedTask.id,
      'system',
      null,
      'Task execution stopped because one or more subtasks failed or remain deadlocked.',
    );
    return failedTask;
  }
}
