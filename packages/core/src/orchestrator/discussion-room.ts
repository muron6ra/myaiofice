import type {
  AgentProfile,
  MessageRecord,
  ProjectConfig,
  TaskRun,
} from '@myaioffice/shared';
import type { AgentRepo, ApprovalRepo, MessageRepo, TaskRepo } from '../db/index.js';
import type { LlmGateway } from '../llm/index.js';
import type { ContextAssembler } from '../memory/index.js';
import { PolicyGate, SecretRedactor } from '../security/index.js';
import { createBuiltinFsTools, createBuiltinOfficeCommTools } from '../tools/index.js';
import type { CircuitBreaker } from './circuit-breaker.js';
import {
  TaskLedgerTracker,
  findAgentBySlug,
  getPersistedCliSessionId,
  safeEmitEvent,
  withPersistedCliSessionId,
  type OrchestratorEventHandler,
} from './shared.js';

export interface DiscussionRoomDeps {
  agentRepo: AgentRepo;
  taskRepo: TaskRepo;
  messageRepo: MessageRepo;
  approvalRepo: ApprovalRepo;
  contextAssembler: ContextAssembler;
  llmGateway: LlmGateway;
  circuitBreaker: CircuitBreaker;
  ledgerTracker?: TaskLedgerTracker;
  policyGate?: PolicyGate;
  secretRedactor?: SecretRedactor;
  dbPath?: string;
  onEvent?: OrchestratorEventHandler;
}

export interface AskAgentParams {
  project: ProjectConfig;
  taskRun: TaskRun;
  fromAgent: AgentProfile;
  fromSubtaskId: string | null;
  targetAgentSlug: string;
  question: string;
  context?: string;
  worktreePath?: string;
}

export interface AskAgentResult {
  answer: string;
  blocked?: boolean;
  blockerQuestion?: string;
  limitReached?: boolean;
}

/**
 * Facilitates bounded inter-agent Q&A (`internal_discussion` channel) without polluting `main_chat`.
 * Enforces `CircuitBreaker` discussion round limits and re-reads target agents live from `AgentRepo`.
 */
export class DiscussionRoom {
  private readonly agentRepo: AgentRepo;
  private readonly taskRepo: TaskRepo;
  private readonly messageRepo: MessageRepo;
  private readonly approvalRepo: ApprovalRepo;
  private readonly contextAssembler: ContextAssembler;
  private readonly llmGateway: LlmGateway;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly ledgerTracker?: TaskLedgerTracker;
  private readonly policyGate: PolicyGate;
  private readonly secretRedactor: SecretRedactor;
  private readonly dbPath?: string;
  private readonly onEvent?: OrchestratorEventHandler;

  constructor(deps: DiscussionRoomDeps) {
    this.agentRepo = deps.agentRepo;
    this.taskRepo = deps.taskRepo;
    this.messageRepo = deps.messageRepo;
    this.approvalRepo = deps.approvalRepo;
    this.contextAssembler = deps.contextAssembler;
    this.llmGateway = deps.llmGateway;
    this.circuitBreaker = deps.circuitBreaker;
    this.ledgerTracker = deps.ledgerTracker;
    this.policyGate = deps.policyGate ?? new PolicyGate({ dbPath: deps.dbPath });
    this.secretRedactor = deps.secretRedactor ?? new SecretRedactor();
    this.dbPath = deps.dbPath;
    this.onEvent = deps.onEvent;
  }

  async askAgent(params: AskAgentParams): Promise<AskAgentResult> {
    const liveTask = this.taskRepo.getTask(params.taskRun.id) ?? params.taskRun;
    const priorDiscussions = this.messageRepo
      .listByThread(liveTask.threadId, { visibility: 'internal_discussion' })
      .filter((m) => m.taskRunId === liveTask.id && m.metadata?.direction === 'question');
    const currentRounds = priorDiscussions.length;

    if (this.circuitBreaker.checkDiscussionLimit(liveTask, currentRounds)) {
      const latestForBreak = this.taskRepo.getTask(liveTask.id);
      if (latestForBreak?.status === 'RUNNING') {
        const broken = this.taskRepo.updateTaskProgress(liveTask.id, {
          status: 'CIRCUIT_BROKEN',
          workingState: {
            ...latestForBreak.workingState,
            discussionLimitTripped: true,
            openBlockers: [
              ...(latestForBreak.workingState.openBlockers ?? []),
              `Discussion round limit reached (${currentRounds}/${latestForBreak.cbConfig.maxDiscussionRounds})`,
            ],
          },
        });
        if (broken) {
          safeEmitEvent(this.onEvent, {
            type: 'task_state_changed',
            projectId: params.project.id,
            taskRun: broken,
          });
        }
      }
      return {
        answer: `Discussion round limit (${liveTask.cbConfig.maxDiscussionRounds}) reached; circuit breaker tripped.`,
        limitReached: true,
      };
    }

    const activeAgents = this.agentRepo.listForProject(params.project.id, { activeOnly: true });
    const targetAgent = findAgentBySlug(activeAgents, params.targetAgentSlug);
    if (!targetAgent) {
      return {
        answer: `Agent "${params.targetAgentSlug}" is not active or does not exist in this project.`,
      };
    }
    if (targetAgent.id === params.fromAgent.id) {
      return {
        answer: `Cannot consult self (${targetAgent.slug}) in DiscussionRoom.`,
      };
    }

    const roundNumber = currentRounds + 1;
    const questionContent = params.context?.trim()
      ? `[To ${targetAgent.slug}] ${params.question.trim()}\n\nContext: ${params.context.trim()}`
      : `[To ${targetAgent.slug}] ${params.question.trim()}`;

    const questionMsg: MessageRecord = this.messageRepo.append({
      threadId: liveTask.threadId,
      taskRunId: liveTask.id,
      subtaskId: params.fromSubtaskId,
      senderType: 'agent',
      senderAgentId: params.fromAgent.id,
      visibility: 'internal_discussion',
      content: questionContent,
      metadata: {
        direction: 'question',
        round: roundNumber,
        fromAgentSlug: params.fromAgent.slug,
        targetAgentSlug: targetAgent.slug,
      },
    });

    safeEmitEvent(this.onEvent, {
      type: 'discussion_message',
      projectId: params.project.id,
      threadId: liveTask.threadId,
      taskRunId: liveTask.id,
      message: questionMsg,
    });

    // Re-read fresh target agent right before turn for hot-swap consistency.
    const freshTarget = this.agentRepo.getById(targetAgent.id) ?? targetAgent;

    const discussionPrompt = [
      `Colleague ${params.fromAgent.name} (${params.fromAgent.slug}) asks:`,
      params.question.trim(),
      ...(params.context?.trim() ? ['', `Additional context: ${params.context.trim()}`] : []),
      '',
      'Provide a concise, accurate technical answer. Call report_blocker ONLY if user input is strictly required.',
    ].join('\n');

    const assembled = await this.contextAssembler.assemble({
      projectId: params.project.id,
      agent: freshTarget,
      threadId: liveTask.threadId,
      taskRun: liveTask,
      currentQuery: discussionPrompt,
      maxRecentMessages: 4,
      maxRetrievedMemories: 3,
    });

    let blockerInfo: { reason: string; questionForUser: string } | null = null;
    const blockerTools = createBuiltinOfficeCommTools(
      {
        reportBlocker: (input) => {
          blockerInfo = {
            reason: input.reason,
            questionForUser: input.questionForUser,
          };
          return { recorded: true };
        },
      },
      { allowedTools: ['report_blocker'] },
    );

    const readOnlyAllowed = freshTarget.builtinTools.filter(
      (t) => t === 'read_file' || t === 'list_dir' || t === 'search_files',
    );
    const approvedPaths = Array.isArray(liveTask.workingState.approvedEnvPaths)
      ? liveTask.workingState.approvedEnvPaths.filter((p): p is string => typeof p === 'string')
      : undefined;
    const fsTools =
      params.worktreePath && readOnlyAllowed.length > 0
        ? createBuiltinFsTools({
            worktreePath: params.worktreePath,
            protectedBranches: params.project.protectedBranches,
            policyGate: this.policyGate,
            approvalRepo: this.approvalRepo,
            taskRunId: liveTask.id,
            subtaskId: params.fromSubtaskId,
            agentId: freshTarget.id,
            dbPath: this.dbPath,
            secretRedactor: this.secretRedactor,
            allowedTools: readOnlyAllowed,
            approvedPaths,
            onApprovalCreated: (approval) => {
              safeEmitEvent(this.onEvent, {
                type: 'approval_created',
                projectId: params.project.id,
                approval,
              });
            },
          })
        : {};

    this.ledgerTracker?.seedExisting(liveTask.id);

    const cliSessionKey = `${liveTask.id}:discussion:${params.fromSubtaskId ?? 'root'}:${freshTarget.id}`;
    const existingCliSessionId = getPersistedCliSessionId(liveTask.workingState, cliSessionKey);

    const turn = await this.llmGateway.generateTurn({
      agentId: freshTarget.id,
      projectId: params.project.id,
      taskRunId: liveTask.id,
      cliSessionKey,
      ...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
      ...(existingCliSessionId ? { cliSessionId: existingCliSessionId } : {}),
      onCliSessionId: (key, sessionId) => {
        const current = this.taskRepo.getTask(liveTask.id);
        if (!current) {
          return;
        }
        const nextState = withPersistedCliSessionId(current.workingState, key, sessionId);
        if (nextState !== current.workingState) {
          this.taskRepo.updateTaskProgress(liveTask.id, { workingState: nextState });
        }
      },
      systemMessages: assembled.systemMessagesForLlm,
      messages: assembled.chatMessagesForLlm,
      tools: {
        ...fsTools,
        ...blockerTools,
      },
      maxSteps: 3,
    });

    if (this.ledgerTracker) {
      this.ledgerTracker.accountEntry(params.project.id, liveTask.id, turn.ledgerEntry);
    } else {
      const updatedTask = this.taskRepo.updateTaskProgress(liveTask.id, {
        turnCountDelta: 1,
        spentUsdDelta: turn.usage.costUsd,
      });
      safeEmitEvent(this.onEvent, {
        type: 'cost_updated',
        projectId: params.project.id,
        taskRunId: liveTask.id,
        entry: turn.ledgerEntry,
        ...(updatedTask ? { totalTaskUsd: updatedTask.spentUsd } : {}),
      });
    }

    const capturedBlocker = blockerInfo as { reason: string; questionForUser: string } | null;
    const answerText =
      turn.text.trim() ||
      (capturedBlocker
        ? `User clarification needed: ${capturedBlocker.questionForUser}`
        : 'No additional remarks.');

    const answerMsg: MessageRecord = this.messageRepo.append({
      threadId: liveTask.threadId,
      taskRunId: liveTask.id,
      subtaskId: params.fromSubtaskId,
      senderType: 'agent',
      senderAgentId: freshTarget.id,
      visibility: 'internal_discussion',
      content: answerText,
      metadata: {
        direction: 'answer',
        round: roundNumber,
        replyToMessageId: questionMsg.id,
        fromAgentSlug: freshTarget.slug,
        toAgentSlug: params.fromAgent.slug,
      },
    });

    safeEmitEvent(this.onEvent, {
      type: 'discussion_message',
      projectId: params.project.id,
      threadId: liveTask.threadId,
      taskRunId: liveTask.id,
      message: answerMsg,
    });

    return {
      answer: answerText,
      ...(capturedBlocker
        ? { blocked: true, blockerQuestion: capturedBlocker.questionForUser }
        : {}),
    };
  }
}
