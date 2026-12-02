import { randomUUID } from 'node:crypto';
import {
  MemoryChunkSchema,
  type MemoryChunk,
  type MemorySourceType,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import {
  asNullableString,
  asNumber,
  asString,
  buildSafeFtsQuery,
  decodeFloat32LittleEndian,
  encodeFloat32LittleEndian,
  type SqlRow,
} from './shared.js';

export interface AddMemoryChunkParams {
  id?: string;
  projectId: string;
  sourceType: MemorySourceType;
  sourceRefId?: string | null;
  content: string;
  createdAt?: number;
}

export interface MemoryFtsMatch {
  chunk: MemoryChunk;
  /** Positive relevance score (`-bm25`); larger values indicate stronger keyword matches. */
  score: number;
  /** 1-based BM25 rank within the returned result set. */
  rank: number;
}

export interface MemoryEmbeddingRecord {
  chunkId: string;
  projectId: string;
  dims: number;
  vector: Float32Array;
}

function mapChunkRow(row: SqlRow): MemoryChunk {
  return MemoryChunkSchema.parse({
    id: asString(row.id, 'id'),
    projectId: asString(row.project_id, 'project_id'),
    sourceType: asString(row.source_type, 'source_type'),
    sourceRefId: asNullableString(row.source_ref_id, 'source_ref_id'),
    content: asString(row.content, 'content'),
    createdAt: asNumber(row.created_at, 'created_at'),
  });
}

/**
 * Persistence repository for project-isolated long-term memory chunks, FTS5 keyword index,
 * and little-endian Float32Array BLOB embeddings.
 */
export class MemoryRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  addChunk(input: AddMemoryChunkParams, embedding?: Float32Array): MemoryChunk {
    const chunk = MemoryChunkSchema.parse({
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      sourceType: input.sourceType,
      sourceRefId: input.sourceRefId ?? null,
      content: input.content,
      createdAt: input.createdAt ?? Date.now(),
    });

    return this.officeDb.transaction(() => {
      this.officeDb.db
        .prepare(
          `INSERT INTO memory_chunks (id, project_id, source_type, source_ref_id, content, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          chunk.id,
          chunk.projectId,
          chunk.sourceType,
          chunk.sourceRefId,
          chunk.content,
          chunk.createdAt,
        );

      this.officeDb.db
        .prepare('INSERT INTO memory_fts (chunk_id, project_id, content) VALUES (?, ?, ?)')
        .run(chunk.id, chunk.projectId, chunk.content);

      if (embedding && embedding.length > 0) {
        const bytes = encodeFloat32LittleEndian(embedding);
        this.officeDb.db
          .prepare(
            'INSERT INTO memory_embeddings (chunk_id, project_id, dims, vector) VALUES (?, ?, ?, ?)',
          )
          .run(chunk.id, chunk.projectId, embedding.length, bytes);
      }

      return chunk;
    });
  }

  getChunkById(id: string): MemoryChunk | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM memory_chunks WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapChunkRow(row) : null;
  }

  getChunksByIds(projectId: string, chunkIds: string[]): MemoryChunk[] {
    if (chunkIds.length === 0) {
      return [];
    }
    const placeholders = chunkIds.map(() => '?').join(', ');
    const rows = this.officeDb.db
      .prepare(
        `SELECT * FROM memory_chunks
         WHERE project_id = ? AND id IN (${placeholders})`,
      )
      .all(projectId, ...chunkIds) as SqlRow[];

    const byId = new Map<string, MemoryChunk>();
    for (const row of rows) {
      const chunk = mapChunkRow(row);
      byId.set(chunk.id, chunk);
    }

    return chunkIds
      .map((id) => byId.get(id))
      .filter((chunk): chunk is MemoryChunk => chunk !== undefined);
  }

  searchFts(projectId: string, query: string, limit: number = 10): MemoryFtsMatch[] {
    if (limit <= 0) {
      return [];
    }
    const ftsQuery = buildSafeFtsQuery(query);
    if (!ftsQuery) {
      return [];
    }

    const rows = this.officeDb.db
      .prepare(
        `SELECT c.*, bm25(memory_fts) AS raw_bm25
         FROM memory_fts
         JOIN memory_chunks c ON c.id = memory_fts.chunk_id
         WHERE memory_fts MATCH ? AND memory_fts.project_id = ? AND c.project_id = ?
         ORDER BY raw_bm25 ASC, c.created_at DESC
         LIMIT ?`,
      )
      .all(ftsQuery, projectId, projectId, limit) as SqlRow[];

    return rows.map((row, index) => {
      const rawBm25 = asNumber(row.raw_bm25, 'raw_bm25');
      return {
        chunk: mapChunkRow(row),
        score: rawBm25 <= 0 ? -rawBm25 : 1 / (1 + rawBm25),
        rank: index + 1,
      };
    });
  }

  listEmbeddings(projectId: string): MemoryEmbeddingRecord[] {
    const rows = this.officeDb.db
      .prepare('SELECT chunk_id, project_id, dims, vector FROM memory_embeddings WHERE project_id = ?')
      .all(projectId) as SqlRow[];

    return rows.map((row) => {
      const dims = asNumber(row.dims, 'dims');
      return {
        chunkId: asString(row.chunk_id, 'chunk_id'),
        projectId: asString(row.project_id, 'project_id'),
        dims,
        vector: decodeFloat32LittleEndian(row.vector, dims),
      };
    });
  }

  deleteByProject(projectId: string): number {
    return this.officeDb.transaction(() => {
      this.officeDb.db.prepare('DELETE FROM memory_fts WHERE project_id = ?').run(projectId);
      this.officeDb.db
        .prepare('DELETE FROM memory_embeddings WHERE project_id = ?')
        .run(projectId);
      const result = this.officeDb.db
        .prepare('DELETE FROM memory_chunks WHERE project_id = ?')
        .run(projectId);
      return Number(result.changes);
    });
  }
}
