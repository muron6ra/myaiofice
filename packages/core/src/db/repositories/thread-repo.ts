import { randomUUID } from 'node:crypto';
import {
  CreateThreadInputSchema,
  ThreadRecordSchema,
  type CreateThreadInput,
  type ThreadRecord,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import { asNullableString, asNumber, asString, type SqlRow } from './shared.js';

export interface CreateThreadParams extends CreateThreadInput {
  id?: string;
  rollingSummary?: string;
  summarizedUpToMsgId?: string | null;
  createdAt?: number;
}

function mapThreadRow(row: SqlRow): ThreadRecord {
  return ThreadRecordSchema.parse({
    id: asString(row.id, 'id'),
    projectId: asString(row.project_id, 'project_id'),
    title: asString(row.title, 'title'),
    rollingSummary: asString(row.rolling_summary, 'rolling_summary'),
    summarizedUpToMsgId: asNullableString(row.summarized_up_to_msg_id, 'summarized_up_to_msg_id'),
    createdAt: asNumber(row.created_at, 'created_at'),
  });
}

/** Persistence repository for project-scoped chat threads and rolling summary cursors. */
export class ThreadRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  create(input: CreateThreadParams): ThreadRecord {
    const parsed = CreateThreadInputSchema.parse(input);
    const thread = ThreadRecordSchema.parse({
      id: input.id ?? randomUUID(),
      projectId: parsed.projectId,
      title: parsed.title,
      rollingSummary: input.rollingSummary ?? '',
      summarizedUpToMsgId: input.summarizedUpToMsgId ?? null,
      createdAt: input.createdAt ?? Date.now(),
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO threads (
          id, project_id, title, rolling_summary, summarized_up_to_msg_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        thread.id,
        thread.projectId,
        thread.title,
        thread.rollingSummary,
        thread.summarizedUpToMsgId,
        thread.createdAt,
      );

    return thread;
  }

  getById(id: string): ThreadRecord | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM threads WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapThreadRow(row) : null;
  }

  listByProject(projectId: string): ThreadRecord[] {
    const rows = this.officeDb.db
      .prepare('SELECT * FROM threads WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(projectId) as SqlRow[];
    return rows.map(mapThreadRow);
  }

  updateSummary(
    id: string,
    rollingSummary: string,
    summarizedUpToMsgId: string | null,
  ): ThreadRecord | null {
    const result = this.officeDb.db
      .prepare(
        'UPDATE threads SET rolling_summary = ?, summarized_up_to_msg_id = ? WHERE id = ?',
      )
      .run(rollingSummary, summarizedUpToMsgId, id);

    if (Number(result.changes) === 0) {
      return null;
    }
    return this.getById(id);
  }
}
