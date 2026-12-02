import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import {
  CircuitBreakerConfigSchema,
  SubtaskNodeSchema,
  SubtaskStatusSchema,
  TaskRunSchema,
  TaskStatusSchema,
  TaskWorkingStateSchema,
  UpdateTaskCircuitBreakerInputSchema,
  type CircuitBreakerConfig,
  type SubtaskNode,
  type SubtaskStatus,
  type TaskRun,
  type TaskStatus,
  type TaskWorkingState,
  type UpdateTaskCircuitBreakerInput,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import {
  asNullableString,
  asNumber,
  asString,
  parseJsonColumn,
  type SqlRow,
} from './shared.js';

export interface CreateTaskParams {
  id?: string;
  projectId: string;
  threadId: string;
  goal: string;
  status?: TaskStatus;
  taskBranch?: string;
  baseBranch: string;
  workingState?: TaskWorkingState;
  cbConfig?: Partial<CircuitBreakerConfig>;
  spentUsd?: number;
  turnCount?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface UpdateTaskProgressPatch {
  status?: TaskStatus;
  workingState?: TaskWorkingState;
  spentUsd?: number;
  spentUsdDelta?: number;
  turnCount?: number;
  turnCountDelta?: number;
  updatedAt?: number;
}

export interface CreateSubtaskParams {
  id?: string;
  taskRunId: string;
  assignedAgentId: string;
  title: string;
  acceptanceCriteria: string;
  dependsOnIds?: string[];
  status?: SubtaskStatus;
  worktreePath?: string | null;
  lastErrorHash?: string | null;
  identicalFailureCount?: number;
  resultSummary?: string | null;
}

export interface UpdateSubtaskPatch {
  assignedAgentId?: string;
  title?: string;
  acceptanceCriteria?: string;
  dependsOnIds?: string[];
  status?: SubtaskStatus;
  worktreePath?: string | null;
  lastErrorHash?: string | null;
  identicalFailureCount?: number;
  resultSummary?: string | null;
}

function mapTaskRow(row: SqlRow): TaskRun {
  return TaskRunSchema.parse({
    id: asString(row.id, 'id'),
    projectId: asString(row.project_id, 'project_id'),
    threadId: asString(row.thread_id, 'thread_id'),
    goal: asString(row.goal, 'goal'),
    status: asString(row.status, 'status'),
    taskBranch: asString(row.task_branch, 'task_branch'),
    baseBranch: asString(row.base_branch, 'base_branch'),
    workingState: parseJsonColumn<TaskWorkingState>(row.working_state_json, 'working_state_json'),
    cbConfig: parseJsonColumn<CircuitBreakerConfig>(row.cb_config_json, 'cb_config_json'),
    spentUsd: asNumber(row.spent_usd, 'spent_usd'),
    turnCount: asNumber(row.turn_count, 'turn_count'),
    createdAt: asNumber(row.created_at, 'created_at'),
    updatedAt: asNumber(row.updated_at, 'updated_at'),
  });
}

function mapSubtaskRow(row: SqlRow): SubtaskNode {
  return SubtaskNodeSchema.parse({
    id: asString(row.id, 'id'),
    taskRunId: asString(row.task_run_id, 'task_run_id'),
    assignedAgentId: asString(row.assigned_agent_id, 'assigned_agent_id'),
    title: asString(row.title, 'title'),
    acceptanceCriteria: asString(row.acceptance_criteria, 'acceptance_criteria'),
    dependsOnIds: parseJsonColumn<string[]>(row.depends_on_ids_json, 'depends_on_ids_json'),
    status: asString(row.status, 'status'),
    worktreePath: asNullableString(row.worktree_path, 'worktree_path'),
    lastErrorHash: asNullableString(row.last_error_hash, 'last_error_hash'),
    identicalFailureCount: asNumber(row.identical_failure_count, 'identical_failure_count'),
    resultSummary: asNullableString(row.result_summary, 'result_summary'),
  });
}

/** Persistence repository for TaskRuns and their Subtask DAG nodes. */
export class TaskRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  createTask(input: CreateTaskParams): TaskRun {
    const id = input.id ?? randomUUID();
    const now = input.createdAt ?? Date.now();
    const task = TaskRunSchema.parse({
      id,
      projectId: input.projectId,
      threadId: input.threadId,
      goal: input.goal,
      status: input.status ?? 'QUEUED',
      taskBranch: input.taskBranch ?? `ai-office/task-${id}`,
      baseBranch: input.baseBranch,
      workingState: input.workingState ?? {},
      cbConfig: CircuitBreakerConfigSchema.parse(input.cbConfig ?? {}),
      spentUsd: input.spentUsd ?? 0,
      turnCount: input.turnCount ?? 0,
      createdAt: now,
      updatedAt: input.updatedAt ?? now,
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO task_runs (
          id, project_id, thread_id, goal, status, task_branch, base_branch,
          working_state_json, cb_config_json, spent_usd, turn_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.projectId,
        task.threadId,
        task.goal,
        task.status,
        task.taskBranch,
        task.baseBranch,
        JSON.stringify(task.workingState),
        JSON.stringify(task.cbConfig),
        task.spentUsd,
        task.turnCount,
        task.createdAt,
        task.updatedAt,
      );

    return task;
  }

  getTask(id: string): TaskRun | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM task_runs WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapTaskRow(row) : null;
  }

  listByProject(projectId: string): TaskRun[] {
    const rows = this.officeDb.db
      .prepare('SELECT * FROM task_runs WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(projectId) as SqlRow[];
    return rows.map(mapTaskRow);
  }

  listByStatus(status: TaskStatus | TaskStatus[], projectId?: string): TaskRun[] {
    const statuses = Array.isArray(status) ? status : [status];
    if (statuses.length === 0) {
      return [];
    }
    const validated = statuses.map((s) => TaskStatusSchema.parse(s));
    const placeholders = validated.map(() => '?').join(', ');
    const params: SQLInputValue[] = [...validated];

    let sql = `SELECT * FROM task_runs WHERE status IN (${placeholders})`;
    if (projectId !== undefined) {
      sql += ' AND project_id = ?';
      params.push(projectId);
    }
    sql += ' ORDER BY created_at ASC, rowid ASC';

    const rows = this.officeDb.db.prepare(sql).all(...params) as SqlRow[];
    return rows.map(mapTaskRow);
  }

  updateTaskStatus(id: string, status: TaskStatus, updatedAt: number = Date.now()): TaskRun | null {
    const validatedStatus = TaskStatusSchema.parse(status);
    const result = this.officeDb.db
      .prepare('UPDATE task_runs SET status = ?, updated_at = ? WHERE id = ?')
      .run(validatedStatus, updatedAt, id);

    if (Number(result.changes) === 0) {
      return null;
    }
    return this.getTask(id);
  }

  updateTaskProgress(id: string, patch: UpdateTaskProgressPatch): TaskRun | null {
    const existing = this.getTask(id);
    if (!existing) {
      return null;
    }

    const setClauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.status !== undefined) {
      setClauses.push('status = ?');
      params.push(TaskStatusSchema.parse(patch.status));
    }
    if (patch.workingState !== undefined) {
      const validatedState = TaskWorkingStateSchema.parse(patch.workingState);
      setClauses.push('working_state_json = ?');
      params.push(JSON.stringify(validatedState));
    }
    if (patch.spentUsd !== undefined) {
      setClauses.push('spent_usd = ?');
      params.push(patch.spentUsd);
    } else if (patch.spentUsdDelta !== undefined) {
      setClauses.push('spent_usd = spent_usd + ?');
      params.push(patch.spentUsdDelta);
    }
    if (patch.turnCount !== undefined) {
      setClauses.push('turn_count = ?');
      params.push(patch.turnCount);
    } else if (patch.turnCountDelta !== undefined) {
      setClauses.push('turn_count = turn_count + ?');
      params.push(patch.turnCountDelta);
    }

    setClauses.push('updated_at = ?');
    params.push(patch.updatedAt ?? Date.now());
    params.push(id);

    this.officeDb.db
      .prepare(`UPDATE task_runs SET ${setClauses.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getTask(id);
  }

  updateCircuitBreaker(
    id: string,
    patch: UpdateTaskCircuitBreakerInput,
    updatedAt: number = Date.now(),
  ): TaskRun | null {
    const parsed = UpdateTaskCircuitBreakerInputSchema.parse(patch);
    const existing = this.getTask(id);
    if (!existing) {
      return null;
    }

    const merged = CircuitBreakerConfigSchema.parse({
      ...existing.cbConfig,
      ...parsed,
    });

    this.officeDb.db
      .prepare('UPDATE task_runs SET cb_config_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(merged), updatedAt, id);

    return this.getTask(id);
  }

  createSubtask(input: CreateSubtaskParams): SubtaskNode {
    const subtask = SubtaskNodeSchema.parse({
      id: input.id ?? randomUUID(),
      taskRunId: input.taskRunId,
      assignedAgentId: input.assignedAgentId,
      title: input.title,
      acceptanceCriteria: input.acceptanceCriteria,
      dependsOnIds: input.dependsOnIds ?? [],
      status: input.status ?? 'PENDING',
      worktreePath: input.worktreePath ?? null,
      lastErrorHash: input.lastErrorHash ?? null,
      identicalFailureCount: input.identicalFailureCount ?? 0,
      resultSummary: input.resultSummary ?? null,
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO subtasks (
          id, task_run_id, assigned_agent_id, title, acceptance_criteria,
          depends_on_ids_json, status, worktree_path, last_error_hash,
          identical_failure_count, result_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        subtask.id,
        subtask.taskRunId,
        subtask.assignedAgentId,
        subtask.title,
        subtask.acceptanceCriteria,
        JSON.stringify(subtask.dependsOnIds),
        subtask.status,
        subtask.worktreePath,
        subtask.lastErrorHash,
        subtask.identicalFailureCount,
        subtask.resultSummary,
      );

    return subtask;
  }

  getSubtask(id: string): SubtaskNode | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM subtasks WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapSubtaskRow(row) : null;
  }

  listSubtasks(taskRunId: string): SubtaskNode[] {
    const rows = this.officeDb.db
      .prepare('SELECT * FROM subtasks WHERE task_run_id = ? ORDER BY rowid ASC')
      .all(taskRunId) as SqlRow[];
    return rows.map(mapSubtaskRow);
  }

  updateSubtask(id: string, patch: UpdateSubtaskPatch): SubtaskNode | null {
    const existing = this.getSubtask(id);
    if (!existing) {
      return null;
    }

    const setClauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.assignedAgentId !== undefined) {
      setClauses.push('assigned_agent_id = ?');
      params.push(patch.assignedAgentId);
    }
    if (patch.title !== undefined) {
      setClauses.push('title = ?');
      params.push(patch.title);
    }
    if (patch.acceptanceCriteria !== undefined) {
      setClauses.push('acceptance_criteria = ?');
      params.push(patch.acceptanceCriteria);
    }
    if (patch.dependsOnIds !== undefined) {
      setClauses.push('depends_on_ids_json = ?');
      params.push(JSON.stringify(patch.dependsOnIds));
    }
    if (patch.status !== undefined) {
      setClauses.push('status = ?');
      params.push(SubtaskStatusSchema.parse(patch.status));
    }
    if (patch.worktreePath !== undefined) {
      setClauses.push('worktree_path = ?');
      params.push(patch.worktreePath);
    }
    if (patch.lastErrorHash !== undefined) {
      setClauses.push('last_error_hash = ?');
      params.push(patch.lastErrorHash);
    }
    if (patch.identicalFailureCount !== undefined) {
      setClauses.push('identical_failure_count = ?');
      params.push(patch.identicalFailureCount);
    }
    if (patch.resultSummary !== undefined) {
      setClauses.push('result_summary = ?');
      params.push(patch.resultSummary);
    }

    if (setClauses.length === 0) {
      return existing;
    }

    params.push(id);
    this.officeDb.db
      .prepare(`UPDATE subtasks SET ${setClauses.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getSubtask(id);
  }
}
