import { randomUUID } from 'node:crypto';
import {
  TokenLedgerEntrySchema,
  TokenMetricsSummarySchema,
  type AgentTokenMetricsDto,
  type LlmProvider,
  type TokenLedgerEntry,
  type TokenMetricsSummaryDto,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import {
  asNullableString,
  asNumber,
  asString,
  type SqlRow,
} from './shared.js';

export interface RecordTokenLedgerParams {
  id?: string;
  projectId: string;
  taskRunId?: string | null;
  agentId: string;
  provider: LlmProvider;
  model: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  createdAt?: number;
}

function mapLedgerRow(row: SqlRow): TokenLedgerEntry {
  return TokenLedgerEntrySchema.parse({
    id: asString(row.id, 'id'),
    projectId: asString(row.project_id, 'project_id'),
    taskRunId: asNullableString(row.task_run_id, 'task_run_id'),
    agentId: asString(row.agent_id, 'agent_id'),
    provider: asString(row.provider, 'provider'),
    model: asString(row.model, 'model'),
    inputTokens: asNumber(row.input_tokens, 'input_tokens'),
    cachedInputTokens: asNumber(row.cached_input_tokens, 'cached_input_tokens'),
    outputTokens: asNumber(row.output_tokens, 'output_tokens'),
    costUsd: asNumber(row.cost_usd, 'cost_usd'),
    latencyMs: asNumber(row.latency_ms, 'latency_ms'),
    createdAt: asNumber(row.created_at, 'created_at'),
  });
}

/** Persistence repository for per-call LLM token, prompt-cache, cost, and latency metrics. */
export class LedgerRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  record(input: RecordTokenLedgerParams): TokenLedgerEntry {
    const entry = TokenLedgerEntrySchema.parse({
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      taskRunId: input.taskRunId ?? null,
      agentId: input.agentId,
      provider: input.provider,
      model: input.model,
      inputTokens: input.inputTokens,
      cachedInputTokens: input.cachedInputTokens ?? 0,
      outputTokens: input.outputTokens,
      costUsd: input.costUsd,
      latencyMs: input.latencyMs,
      createdAt: input.createdAt ?? Date.now(),
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO token_ledger (
          id, project_id, task_run_id, agent_id, provider, model,
          input_tokens, cached_input_tokens, output_tokens, cost_usd, latency_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.projectId,
        entry.taskRunId,
        entry.agentId,
        entry.provider,
        entry.model,
        entry.inputTokens,
        entry.cachedInputTokens,
        entry.outputTokens,
        entry.costUsd,
        entry.latencyMs,
        entry.createdAt,
      );

    return entry;
  }

  listByProject(projectId: string, limit?: number): TokenLedgerEntry[] {
    if (limit !== undefined && limit <= 0) {
      return [];
    }
    if (limit !== undefined) {
      const rows = this.officeDb.db
        .prepare(
          'SELECT * FROM token_ledger WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        )
        .all(projectId, limit) as SqlRow[];
      return rows.map(mapLedgerRow);
    }
    const rows = this.officeDb.db
      .prepare('SELECT * FROM token_ledger WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(projectId) as SqlRow[];
    return rows.map(mapLedgerRow);
  }

  listByTask(taskRunId: string): TokenLedgerEntry[] {
    const rows = this.officeDb.db
      .prepare('SELECT * FROM token_ledger WHERE task_run_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(taskRunId) as SqlRow[];
    return rows.map(mapLedgerRow);
  }

  summarizeByProject(projectId: string): TokenMetricsSummaryDto {
    return this.buildSummary(projectId, null, 'l.project_id = ?', projectId);
  }

  summarizeByTask(taskRunId: string): TokenMetricsSummaryDto | null {
    const taskRow = this.officeDb.db
      .prepare('SELECT project_id FROM task_runs WHERE id = ?')
      .get(taskRunId) as SqlRow | undefined;

    let projectId = taskRow ? asString(taskRow.project_id, 'project_id') : null;
    if (!projectId) {
      const ledgerRow = this.officeDb.db
        .prepare('SELECT project_id FROM token_ledger WHERE task_run_id = ? LIMIT 1')
        .get(taskRunId) as SqlRow | undefined;
      projectId = ledgerRow ? asString(ledgerRow.project_id, 'project_id') : null;
    }

    if (!projectId) {
      return null;
    }

    return this.buildSummary(projectId, taskRunId, 'l.task_run_id = ?', taskRunId);
  }

  private buildSummary(
    projectId: string,
    taskRunId: string | null,
    whereClause: string,
    filterParam: string,
  ): TokenMetricsSummaryDto {
    const rows = this.officeDb.db
      .prepare(
        `SELECT
           l.agent_id AS agent_id,
           MAX(a.slug) AS agent_slug,
           MAX(a.name) AS agent_name,
           COALESCE(SUM(l.input_tokens), 0) AS input_tokens,
           COALESCE(SUM(l.cached_input_tokens), 0) AS cached_input_tokens,
           COALESCE(SUM(l.output_tokens), 0) AS output_tokens,
           COALESCE(SUM(l.cost_usd), 0) AS cost_usd,
           COUNT(*) AS call_count
         FROM token_ledger l
         LEFT JOIN agents a ON a.id = l.agent_id
         WHERE ${whereClause}
         GROUP BY l.agent_id
         ORDER BY cost_usd DESC, l.agent_id ASC`,
      )
      .all(filterParam) as SqlRow[];

    let totalInputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let callCount = 0;

    const byAgent: AgentTokenMetricsDto[] = rows.map((row) => {
      const inputTokens = asNumber(row.input_tokens, 'input_tokens');
      const cachedInputTokens = asNumber(row.cached_input_tokens, 'cached_input_tokens');
      const outputTokens = asNumber(row.output_tokens, 'output_tokens');
      const costUsd = asNumber(row.cost_usd, 'cost_usd');
      const agentCalls = asNumber(row.call_count, 'call_count');
      const agentSlug = asNullableString(row.agent_slug, 'agent_slug');
      const agentName = asNullableString(row.agent_name, 'agent_name');

      totalInputTokens += inputTokens;
      totalCachedInputTokens += cachedInputTokens;
      totalOutputTokens += outputTokens;
      totalCostUsd += costUsd;
      callCount += agentCalls;

      return {
        agentId: asString(row.agent_id, 'agent_id'),
        ...(agentSlug ? { agentSlug } : {}),
        ...(agentName ? { agentName } : {}),
        inputTokens,
        cachedInputTokens,
        outputTokens,
        costUsd,
        callCount: agentCalls,
      };
    });

    const cacheHitRatio =
      totalInputTokens > 0
        ? Math.min(1, Math.max(0, totalCachedInputTokens / totalInputTokens))
        : 0;

    return TokenMetricsSummarySchema.parse({
      projectId,
      taskRunId,
      totalInputTokens,
      totalCachedInputTokens,
      totalOutputTokens,
      totalCostUsd,
      cacheHitRatio,
      callCount,
      byAgent,
    });
  }
}
