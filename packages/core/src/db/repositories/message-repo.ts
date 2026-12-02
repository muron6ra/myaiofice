import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import {
  MessageRecordSchema,
  MessageVisibilitySchema,
  type MessageRecord,
  type MessageSenderType,
  type MessageVisibility,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import {
  asNullableString,
  asNumber,
  asString,
  parseJsonColumn,
  type SqlRow,
} from './shared.js';

export interface AppendMessageParams {
  id?: string;
  threadId: string;
  taskRunId?: string | null;
  subtaskId?: string | null;
  senderType: MessageSenderType;
  senderAgentId?: string | null;
  visibility: MessageVisibility;
  content: string;
  metadata?: Record<string, unknown>;
  createdAt?: number;
}

export interface ListMessagesOptions {
  visibility?: MessageVisibility | MessageVisibility[];
  limit?: number;
  afterMessageId?: string;
}

function mapMessageRow(row: SqlRow): MessageRecord {
  return MessageRecordSchema.parse({
    id: asString(row.id, 'id'),
    threadId: asString(row.thread_id, 'thread_id'),
    taskRunId: asNullableString(row.task_run_id, 'task_run_id'),
    subtaskId: asNullableString(row.subtask_id, 'subtask_id'),
    senderType: asString(row.sender_type, 'sender_type'),
    senderAgentId: asNullableString(row.sender_agent_id, 'sender_agent_id'),
    visibility: asString(row.visibility, 'visibility'),
    content: asString(row.content, 'content'),
    metadata: parseJsonColumn<Record<string, unknown>>(row.metadata_json, 'metadata_json'),
    createdAt: asNumber(row.created_at, 'created_at'),
  });
}

function appendVisibilityFilter(
  visibility: MessageVisibility | MessageVisibility[] | undefined,
  clauses: string[],
  params: SQLInputValue[],
): boolean {
  if (visibility === undefined) {
    return true;
  }
  const values = Array.isArray(visibility) ? visibility : [visibility];
  if (values.length === 0) {
    return false;
  }
  const validated = values.map((v) => MessageVisibilitySchema.parse(v));
  if (validated.length === 1) {
    clauses.push('visibility = ?');
    params.push(validated[0]!);
  } else {
    clauses.push(`visibility IN (${validated.map(() => '?').join(', ')})`);
    params.push(...validated);
  }
  return true;
}

/** Persistence repository for thread messages across main chat, internal discussion, and tool traces. */
export class MessageRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  append(input: AppendMessageParams): MessageRecord {
    const message = MessageRecordSchema.parse({
      id: input.id ?? randomUUID(),
      threadId: input.threadId,
      taskRunId: input.taskRunId ?? null,
      subtaskId: input.subtaskId ?? null,
      senderType: input.senderType,
      senderAgentId: input.senderAgentId ?? null,
      visibility: input.visibility,
      content: input.content,
      metadata: input.metadata ?? {},
      createdAt: input.createdAt ?? Date.now(),
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO messages (
          id, thread_id, task_run_id, subtask_id, sender_type,
          sender_agent_id, visibility, content, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.threadId,
        message.taskRunId,
        message.subtaskId,
        message.senderType,
        message.senderAgentId,
        message.visibility,
        message.content,
        JSON.stringify(message.metadata),
        message.createdAt,
      );

    return message;
  }

  listByThread(threadId: string, opts?: ListMessagesOptions): MessageRecord[] {
    if (opts?.limit !== undefined && opts.limit <= 0) {
      return [];
    }

    const clauses: string[] = ['thread_id = ?'];
    const params: SQLInputValue[] = [threadId];

    if (!appendVisibilityFilter(opts?.visibility, clauses, params)) {
      return [];
    }

    if (opts?.afterMessageId !== undefined) {
      const cursor = this.officeDb.db
        .prepare('SELECT created_at, rowid FROM messages WHERE id = ? AND thread_id = ?')
        .get(opts.afterMessageId, threadId) as SqlRow | undefined;
      if (!cursor) {
        throw new Error(
          `Cursor message "${opts.afterMessageId}" not found in thread "${threadId}"`,
        );
      }
      const cursorCreatedAt = asNumber(cursor.created_at, 'created_at');
      const cursorRowId = asNumber(cursor.rowid, 'rowid');
      clauses.push('(created_at > ? OR (created_at = ? AND rowid > ?))');
      params.push(cursorCreatedAt, cursorCreatedAt, cursorRowId);
    }

    let sql = `SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`;
    if (opts?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(opts.limit);
    }

    const rows = this.officeDb.db.prepare(sql).all(...params) as SqlRow[];
    return rows.map(mapMessageRow);
  }

  /**
   * Returns up to `limit` most recent messages in chronological (oldest-to-newest) order.
   */
  listRecent(
    threadId: string,
    limit: number,
    visibility?: MessageVisibility | MessageVisibility[],
  ): MessageRecord[] {
    if (limit <= 0) {
      return [];
    }

    const clauses: string[] = ['thread_id = ?'];
    const params: SQLInputValue[] = [threadId];

    if (!appendVisibilityFilter(visibility, clauses, params)) {
      return [];
    }

    params.push(limit);
    const rows = this.officeDb.db
      .prepare(
        `SELECT * FROM messages
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params) as SqlRow[];

    return rows.reverse().map(mapMessageRow);
  }
}
