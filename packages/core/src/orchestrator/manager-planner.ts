import {
  isLocalProvider,
  type AgentProfile,
  type ProjectConfig,
  type SubtaskNode,
  type TaskRun,
} from '@myaioffice/shared';
import type { AgentRepo, TaskRepo } from '../db/index.js';
import type { LlmGateway } from '../llm/index.js';
import type { ContextAssembler } from '../memory/index.js';
import {
  TaskLedgerTracker,
  extractJsonObject,
  findExecutableAgentBySlug,
  fitPromptToTokenBudget,
  pickFallbackExecutionAgent,
  safeEmitEvent,
  withSafeCliPlanningMode,
  type OrchestratorEventHandler,
} from './shared.js';

export interface ManagerPlannerDeps {
  agentRepo: AgentRepo;
  taskRepo: TaskRepo;
  contextAssembler: ContextAssembler;
  llmGateway: LlmGateway;
  ledgerTracker?: TaskLedgerTracker;
  onEvent?: OrchestratorEventHandler;
}

export interface CreatePlanParams {
  project: ProjectConfig;
  threadId: string;
  taskRun: TaskRun;
  userGoal: string;
  localOnly?: boolean;
}

export interface PlannedSubtaskDraft {
  key: string;
  assignedAgentSlug: string;
  title: string;
  acceptanceCriteria: string;
  dependsOnKeys: string[];
}

export interface CreateMergeConflictSubtaskParams {
  taskRun: TaskRun;
  conflictFiles: string[];
  conflictingSubtaskTitle: string;
  conflictingSubtaskId?: string;
  conflictingBranchName?: string;
  preferredAgentId?: string;
}

function topologicallySortDrafts(drafts: readonly PlannedSubtaskDraft[]): PlannedSubtaskDraft[] {
  const byKey = new Map<string, PlannedSubtaskDraft>();
  for (const draft of drafts) {
    if (byKey.has(draft.key)) {
      throw new Error(`Duplicate subtask key "${draft.key}" in manager plan`);
    }
    byKey.set(draft.key, draft);
  }

  const normalizedDrafts: PlannedSubtaskDraft[] = drafts.map((draft) => {
    const validDeps: string[] = [];
    const seenDeps = new Set<string>();
    for (const rawDep of draft.dependsOnKeys) {
      const dep = rawDep.trim();
      if (!dep) continue;
      if (dep === draft.key) {
        throw new Error(`Cycle detected: subtask "${draft.key}" depends on itself`);
      }
      // Repair unknown dependency keys gracefully while preserving valid graph edges.
      if (byKey.has(dep) && !seenDeps.has(dep)) {
        seenDeps.add(dep);
        validDeps.push(dep);
      }
    }
    return { ...draft, dependsOnKeys: validDeps };
  });

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const draft of normalizedDrafts) {
    inDegree.set(draft.key, draft.dependsOnKeys.length);
    dependents.set(draft.key, []);
  }
  for (const draft of normalizedDrafts) {
    for (const dep of draft.dependsOnKeys) {
      dependents.get(dep)!.push(draft.key);
    }
  }

  const queue: string[] = [];
  for (const draft of normalizedDrafts) {
    if ((inDegree.get(draft.key) ?? 0) === 0) {
      queue.push(draft.key);
    }
  }

  const ordered: PlannedSubtaskDraft[] = [];
  const normByKey = new Map(normalizedDrafts.map((d) => [d.key, d]));

  while (queue.length > 0) {
    const currentKey = queue.shift()!;
    ordered.push(normByKey.get(currentKey)!);
    for (const nextKey of dependents.get(currentKey) ?? []) {
      const nextDegree = (inDegree.get(nextKey) ?? 0) - 1;
      inDegree.set(nextKey, nextDegree);
      if (nextDegree === 0) {
        queue.push(nextKey);
      }
    }
  }

  if (ordered.length !== normalizedDrafts.length) {
    const remaining = normalizedDrafts
      .filter((d) => !ordered.some((o) => o.key === d.key))
      .map((d) => d.key);
    throw new Error(`Cycle detected in manager subtask plan: ${remaining.join(', ')}`);
  }

  return ordered;
}

function formatSpecialistRoster(specialists: readonly AgentProfile[]): string {
  if (specialists.length === 0) {
    return '- (no active specialists configured; assign to @manager)';
  }
  return specialists
    .map((s) => {
      const summary = s.systemPrompt.replace(/\s+/g, ' ').trim().slice(0, 120);
      return `- ${s.slug} (${s.name}): ${summary}`;
    })
    .join('\n');
}

/**
 * Generates and persists acyclic subtask DAG plans using the project's active `manager`
 * agent, and creates conflict-resolution subtasks when `LocalMergeCoordinator` detects conflicts.
 */
export class ManagerPlanner {
  private readonly agentRepo: AgentRepo;
  private readonly taskRepo: TaskRepo;
  private readonly contextAssembler: ContextAssembler;
  private readonly llmGateway: LlmGateway;
  private readonly ledgerTracker?: TaskLedgerTracker;
  private readonly onEvent?: OrchestratorEventHandler;

  constructor(deps: ManagerPlannerDeps) {
    this.agentRepo = deps.agentRepo;
    this.taskRepo = deps.taskRepo;
    this.contextAssembler = deps.contextAssembler;
    this.llmGateway = deps.llmGateway;
    this.ledgerTracker = deps.ledgerTracker;
    this.onEvent = deps.onEvent;
  }

  async createPlan(params: CreatePlanParams): Promise<PlannedSubtaskDraft[]> {
    const allActiveAgents = this.agentRepo.listForProject(params.project.id, { activeOnly: true });
    const activeAgents = params.localOnly
      ? allActiveAgents.filter((a) => isLocalProvider(a.provider))
      : allActiveAgents;
    const manager = activeAgents.find((a) => a.roleKind === 'manager');
    if (!manager) {
      throw new Error(`No active manager agent configured for project "${params.project.id}"`);
    }

    const specialists = activeAgents.filter((a) => a.roleKind === 'specialist');
    const fallbackAgent = pickFallbackExecutionAgent(activeAgents);
    if (!fallbackAgent) {
      throw new Error(`No active agent available to execute subtasks for project "${params.project.id}"`);
    }

    const planningInstruction = [
      'Decompose the user goal into an acyclic subtask DAG.',
      'Return ONLY a single JSON object (no markdown explanation):',
      '{ "subtasks": [{ "key": string, "assignedAgentSlug": string, "title": string, "acceptanceCriteria": string, "dependsOnKeys": string[] }] }',
      'Available active specialists:',
      formatSpecialistRoster(specialists),
    ].join('\n');

    const assembled = await this.contextAssembler.assemble({
      projectId: params.project.id,
      agent: manager,
      threadId: params.threadId,
      taskRun: params.taskRun,
      currentQuery: params.userGoal,
      rosterAgents: activeAgents,
    });

    const budgeted = fitPromptToTokenBudget({
      systemMessages: [
        ...assembled.systemMessagesForLlm,
        { role: 'system', content: planningInstruction },
      ],
      chatMessages: assembled.chatMessagesForLlm,
      maxContextTokens: manager.maxContextTokens,
      preserveLastSystemMessage: true,
    });

    this.ledgerTracker?.seedExisting(params.taskRun.id);

    const turn = await withSafeCliPlanningMode(this.agentRepo, manager, () =>
      this.llmGateway.generateTurn({
        agentId: manager.id,
        projectId: params.project.id,
        taskRunId: params.taskRun.id,
        systemMessages: budgeted.systemMessages,
        messages: budgeted.messages,
        maxSteps: 1,
      }),
    );

    if (this.ledgerTracker) {
      this.ledgerTracker.accountEntry(params.project.id, params.taskRun.id, turn.ledgerEntry);
    } else {
      const updatedTask = this.taskRepo.updateTaskProgress(params.taskRun.id, {
        turnCountDelta: 1,
        spentUsdDelta: turn.usage.costUsd,
      });
      safeEmitEvent(this.onEvent, {
        type: 'cost_updated',
        projectId: params.project.id,
        taskRunId: params.taskRun.id,
        entry: turn.ledgerEntry,
        ...(updatedTask ? { totalTaskUsd: updatedTask.spentUsd } : {}),
      });
    }

    const parsed = extractJsonObject(turn.text);
    const rawSubtasks = parsed?.subtasks;
    if (!Array.isArray(rawSubtasks) || rawSubtasks.length === 0) {
      throw new Error('Manager planner returned empty or unparseable subtask DAG');
    }

    const drafts: PlannedSubtaskDraft[] = rawSubtasks.map((item, idx) => {
      if (!item || typeof item !== 'object') {
        throw new Error(`Invalid subtask entry at index ${idx}`);
      }
      const record = item as Record<string, unknown>;
      const key =
        typeof record.key === 'string' && record.key.trim().length > 0
          ? record.key.trim()
          : `step-${idx + 1}`;
      const title =
        typeof record.title === 'string' && record.title.trim().length > 0
          ? record.title.trim()
          : '';
      if (!title) {
        throw new Error(`Subtask "${key}" is missing a non-empty title`);
      }
      const acceptanceCriteria =
        typeof record.acceptanceCriteria === 'string' && record.acceptanceCriteria.trim().length > 0
          ? record.acceptanceCriteria.trim()
          : title;
      const requestedSlug =
        typeof record.assignedAgentSlug === 'string' ? record.assignedAgentSlug.trim() : '';
      const resolvedAgent =
        (requestedSlug ? findExecutableAgentBySlug(activeAgents, requestedSlug) : undefined) ??
        fallbackAgent;
      const dependsOnKeys = Array.isArray(record.dependsOnKeys)
        ? record.dependsOnKeys.filter((d): d is string => typeof d === 'string')
        : [];

      return {
        key,
        assignedAgentSlug: resolvedAgent.slug,
        title,
        acceptanceCriteria,
        dependsOnKeys,
      };
    });

    const sorted = topologicallySortDrafts(drafts);
    const keyToSubtaskId = new Map<string, string>();

    for (const draft of sorted) {
      const assignedAgent =
        findExecutableAgentBySlug(activeAgents, draft.assignedAgentSlug) ?? fallbackAgent;
      const dependsOnIds = draft.dependsOnKeys
        .map((depKey) => keyToSubtaskId.get(depKey))
        .filter((id): id is string => Boolean(id));

      const created = this.taskRepo.createSubtask({
        taskRunId: params.taskRun.id,
        assignedAgentId: assignedAgent.id,
        title: draft.title,
        acceptanceCriteria: draft.acceptanceCriteria,
        dependsOnIds,
        status: dependsOnIds.length === 0 ? 'READY' : 'PENDING',
      });
      keyToSubtaskId.set(draft.key, created.id);

      safeEmitEvent(this.onEvent, {
        type: 'subtask_updated',
        projectId: params.project.id,
        subtask: created,
      });
    }

    return sorted;
  }

  createMergeConflictSubtask(
    params: CreateMergeConflictSubtaskParams,
  ): Promise<SubtaskNode> {
    const activeAgents = this.agentRepo.listForProject(params.taskRun.projectId, {
      activeOnly: true,
    });
    const assignee = pickFallbackExecutionAgent(activeAgents, params.preferredAgentId);
    if (!assignee) {
      throw new Error(
        `No active specialist or manager available to resolve merge conflict for task "${params.taskRun.id}"`,
      );
    }

    const fileList =
      params.conflictFiles.length > 0 ? params.conflictFiles.join(', ') : '(unspecified files)';
    const branchNote = params.conflictingBranchName
      ? ` Conflicting changes remain on branch "${params.conflictingBranchName}".`
      : '';

    const subtask = this.taskRepo.createSubtask({
      taskRunId: params.taskRun.id,
      assignedAgentId: assignee.id,
      title: `MERGE_CONFLICT_RESOLUTION: ${params.conflictingSubtaskTitle}`,
      acceptanceCriteria: [
        `Resolve merge conflicts from "${params.conflictingSubtaskTitle}" on task branch "${params.taskRun.taskBranch}".`,
        `Conflicting files: ${fileList}.${branchNote}`,
        'Inspect current files in your worktree, reconcile both sets of changes cleanly, run verification tests, and call complete_subtask.',
      ].join(' '),
      dependsOnIds: [],
      status: 'READY',
    });

    safeEmitEvent(this.onEvent, {
      type: 'subtask_updated',
      projectId: params.taskRun.projectId,
      subtask,
    });

    return Promise.resolve(subtask);
  }
}
