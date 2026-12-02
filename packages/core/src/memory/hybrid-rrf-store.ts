import type { MemoryChunk, MemorySourceType } from '@myaioffice/shared';
import type { MemoryRepo } from '../db/index.js';
import type { EmbeddingService } from '../llm/index.js';

/** Standard Reciprocal Rank Fusion constant (`k = 60`). */
export const RRF_K = 60;

/** Computes exact Float64-accumulated cosine similarity between two Float32Array vectors. */
export function computeCosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  if (normA <= 0 || normB <= 0) {
    return 0;
  }

  const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(similarity) ? similarity : 0;
}

/** Dependencies injected into {@link HybridRrfStore}. */
export interface HybridRrfStoreDependencies {
  memoryRepo: MemoryRepo;
  embeddingService: EmbeddingService;
}

/** Input payload for indexing a new project memory chunk. */
export interface IngestMemoryParams {
  id?: string;
  projectId: string;
  sourceType: MemorySourceType;
  sourceRefId?: string | null;
  content: string;
  createdAt?: number;
}

/** Ranked memory chunk returned by {@link HybridRrfStore.search}. */
export interface ScoredMemoryChunk {
  chunk: MemoryChunk;
  rrfScore: number;
  bm25Rank: number | null;
  vectorRank: number | null;
  bm25Score: number | null;
  cosineSimilarity: number | null;
}

/**
 * Project-isolated hybrid retrieval store fusing SQLite FTS5 BM25 keyword ranks
 * and Float32Array vector cosine similarity ranks via Reciprocal Rank Fusion (`k = 60`).
 */
export class HybridRrfStore {
  private readonly memoryRepo: MemoryRepo;
  private readonly embeddingService: EmbeddingService;

  constructor(deps: HybridRrfStoreDependencies) {
    this.memoryRepo = deps.memoryRepo;
    this.embeddingService = deps.embeddingService;
  }

  async ingestMemory(input: IngestMemoryParams): Promise<MemoryChunk> {
    const vector = await this.embeddingService.embedOne(input.content);
    return this.memoryRepo.addChunk(
      {
        id: input.id,
        projectId: input.projectId,
        sourceType: input.sourceType,
        sourceRefId: input.sourceRefId ?? null,
        content: input.content,
        createdAt: input.createdAt,
      },
      vector,
    );
  }

  async search(projectId: string, query: string, limit: number = 4): Promise<ScoredMemoryChunk[]> {
    if (limit <= 0 || query.trim().length === 0) {
      return [];
    }

    const candidateLimit = limit * 3;
    const ftsMatches = this.memoryRepo.searchFts(projectId, query, candidateLimit);
    const embeddings = this.memoryRepo.listEmbeddings(projectId);

    const bm25ById = new Map<string, { chunk: MemoryChunk; rank: number; score: number }>();
    for (const match of ftsMatches) {
      bm25ById.set(match.chunk.id, {
        chunk: match.chunk,
        rank: match.rank,
        score: match.score,
      });
    }

    const vecById = new Map<string, { rank: number; similarity: number }>();
    if (embeddings.length > 0) {
      const queryVector = await this.embeddingService.embedOne(query);
      const scoredVectors = embeddings
        .map((record) => ({
          chunkId: record.chunkId,
          similarity: computeCosineSimilarity(queryVector, record.vector),
        }))
        .filter((item) => item.similarity > 0)
        .sort((a, b) => {
          const diff = b.similarity - a.similarity;
          return Math.abs(diff) > 1e-12 ? diff : a.chunkId.localeCompare(b.chunkId);
        })
        .slice(0, candidateLimit);

      for (let i = 0; i < scoredVectors.length; i += 1) {
        const item = scoredVectors[i]!;
        vecById.set(item.chunkId, {
          rank: i + 1,
          similarity: item.similarity,
        });
      }
    }

    const candidateIds = [...new Set([...bm25ById.keys(), ...vecById.keys()])];
    if (candidateIds.length === 0) {
      return [];
    }

    const missingIds = candidateIds.filter((id) => !bm25ById.has(id));
    const hydratedChunks = new Map<string, MemoryChunk>();
    for (const [id, entry] of bm25ById) {
      hydratedChunks.set(id, entry.chunk);
    }
    if (missingIds.length > 0) {
      for (const chunk of this.memoryRepo.getChunksByIds(projectId, missingIds)) {
        hydratedChunks.set(chunk.id, chunk);
      }
    }

    const fused: ScoredMemoryChunk[] = [];
    for (const id of candidateIds) {
      const chunk = hydratedChunks.get(id);
      if (!chunk || chunk.projectId !== projectId) {
        continue;
      }

      const bm25 = bm25ById.get(id);
      const vec = vecById.get(id);
      const bm25Rank = bm25 ? bm25.rank : null;
      const vectorRank = vec ? vec.rank : null;

      const rrfScore =
        (bm25Rank !== null ? 1 / (RRF_K + bm25Rank) : 0) +
        (vectorRank !== null ? 1 / (RRF_K + vectorRank) : 0);

      fused.push({
        chunk,
        rrfScore,
        bm25Rank,
        vectorRank,
        bm25Score: bm25 ? bm25.score : null,
        cosineSimilarity: vec ? vec.similarity : null,
      });
    }

    fused.sort((a, b) => {
      const rrfDiff = b.rrfScore - a.rrfScore;
      if (Math.abs(rrfDiff) > 1e-12) {
        return rrfDiff;
      }
      const secondaryA = (a.cosineSimilarity ?? 0) + (a.bm25Score ?? 0);
      const secondaryB = (b.cosineSimilarity ?? 0) + (b.bm25Score ?? 0);
      if (Math.abs(secondaryB - secondaryA) > 1e-12) {
        return secondaryB - secondaryA;
      }
      if (b.chunk.createdAt !== a.chunk.createdAt) {
        return b.chunk.createdAt - a.chunk.createdAt;
      }
      return a.chunk.id.localeCompare(b.chunk.id);
    });

    return fused.slice(0, limit);
  }
}
