import { randomUUID } from 'node:crypto';
import {
  ApprovalRequestSchema,
  type ApprovalActionKind,
  type ApprovalPayload,
  type ApprovalRequest,
  type ApprovalStatus,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import {
  asNullableNumber,
  asNullableString,
  asNumber,
  asString,
  parseJsonColumn,
  type SqlRow,
} from './shared.js';

export interface CreateApprovalParams {
  id?: string;
  taskRunId: string;
  subtaskId?: string | null;
  agentId: string;
  actionKind: ApprovalActionKind;
  payload: ApprovalPayload;
  status?: ApprovalStatus;
  reviewerNote?: string | null;
  createdAt?: number;
  resolvedAt?: number | null;
}

function mapApprovalRow(row: SqlRow): ApprovalRequest {
  return ApprovalRequestSchema.parse({
    id: asString(row.id, 'id'),
    taskRunId: asString(row.task_run_id, 'task_run_id'),
    subtaskId: asNullableString(row.subtask_id, 'subtask_id'),
    agentId: asString(row.agent_id, 'agent_id'),
    actionKind: asString(row.action_kind, 'action_kind'),
    payload: parseJsonColumn<ApprovalPayload>(row.payload_json, 'payload_json'),
    status: asString(row.status, 'status'),
    reviewerNote: asNullableString(row.reviewer_note, 'reviewer_note'),
    createdAt: asNumber(row.created_at, 'created_at'),
    resolvedAt: asNullableNumber(row.resolved_at, 'resolved_at'),
  });
}

/** Persistence repository for PolicyGate approval requests awaiting or resolved by the user. */
export class ApprovalRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  create(input: CreateApprovalParams): ApprovalRequest {
    const approval = ApprovalRequestSchema.parse({
      id: input.id ?? randomUUID(),
      taskRunId: input.taskRunId,
      subtaskId: input.subtaskId ?? null,
      agentId: input.agentId,
      actionKind: input.actionKind,
      payload: input.payload,
      status: input.status ?? 'PENDING',
      reviewerNote: input.reviewerNote ?? null,
      createdAt: input.createdAt ?? Date.now(),
      resolvedAt: input.resolvedAt ?? null,
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO approval_requests (
          id, task_run_id, subtask_id, agent_id, action_kind,
          payload_json, status, reviewer_note, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        approval.id,
        approval.taskRunId,
        approval.subtaskId,
        approval.agentId,
        approval.actionKind,
        JSON.stringify(approval.payload),
        approval.status,
        approval.reviewerNote,
        approval.createdAt,
        approval.resolvedAt,
      );

    return approval;
  }

  getById(id: string): ApprovalRequest | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM approval_requests WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapApprovalRow(row) : null;
  }

  listPending(projectId?: string): ApprovalRequest[] {
    if (projectId === undefined) {
      const rows = this.officeDb.db
        .prepare(
          `SELECT * FROM approval_requests
           WHERE status = 'PENDING'
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all() as SqlRow[];
      return rows.map(mapApprovalRow);
    }

    const rows = this.officeDb.db
      .prepare(
        `SELECT a.* FROM approval_requests a
         JOIN task_runs t ON t.id = a.task_run_id
         WHERE a.status = 'PENDING' AND t.project_id = ?
         ORDER BY a.created_at ASC, a.rowid ASC`,
      )
      .all(projectId) as SqlRow[];
    return rows.map(mapApprovalRow);
  }

  listByTask(taskRunId: string): ApprovalRequest[] {
    const rows = this.officeDb.db
      .prepare(
        'SELECT * FROM approval_requests WHERE task_run_id = ? ORDER BY created_at ASC, rowid ASC',
      )
      .all(taskRunId) as SqlRow[];
    return rows.map(mapApprovalRow);
  }

  resolve(
    id: string,
    status: Exclude<ApprovalStatus, 'PENDING'>,
    reviewerNote: string | null = null,
    resolvedAt: number = Date.now(),
  ): ApprovalRequest | null {
    if (status !== 'APPROVED' && status !== 'REJECTED') {
      throw new Error(`Invalid approval resolution status: ${String(status)}`);
    }

    return this.officeDb.transaction(() => {
      const existing = this.getById(id);
      if (!existing) {
        return null;
      }
      if (existing.status !== 'PENDING') {
        throw new Error(`Approval request "${id}" is already ${existing.status}`);
      }

      this.officeDb.db
        .prepare(
          `UPDATE approval_requests
           SET status = ?, reviewer_note = ?, resolved_at = ?
           WHERE id = ? AND status = 'PENDING'`,
        )
        .run(status, reviewerNote, resolvedAt, id);

      return this.getById(id);
    });
  }
}
