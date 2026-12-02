import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  TokenMetricsSummarySchema,
  nonEmptyTrimmedSchema,
  type AgentProfile,
  type TokenMetricsSummaryDto,
} from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';
import { notFoundError, parseQuery } from './http-helpers.js';

const TokenMetricsQuerySchema = z
  .object({
    projectId: nonEmptyTrimmedSchema.optional(),
    taskRunId: nonEmptyTrimmedSchema.optional(),
  })
  .refine((value) => Boolean(value.projectId || value.taskRunId), {
    message: 'Either projectId or taskRunId query parameter is required',
    path: ['projectId'],
  });

/** Registers REST endpoints for aggregated token, prompt-cache, and cost metrics. */
export function registerMetricsRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/metrics/tokens', async (request) => {
    const query = parseQuery(TokenMetricsQuerySchema, request.query);

    let summary: TokenMetricsSummaryDto | null;
    if (query.taskRunId) {
      summary = ctx.repos.ledger.summarizeByTask(query.taskRunId);
      if (!summary) {
        throw notFoundError(`TaskRun "${query.taskRunId}" not found`);
      }
      if (query.projectId && summary.projectId !== query.projectId) {
        throw notFoundError(
          `TaskRun "${query.taskRunId}" not found for project "${query.projectId}"`,
        );
      }
    } else {
      summary = ctx.repos.ledger.summarizeByProject(query.projectId!);
    }

    const agentCache = new Map<string, AgentProfile | null>();
    const enrichedByAgent = summary.byAgent.map((entry) => {
      if (entry.agentSlug && entry.agentName) {
        return entry;
      }
      let agent = agentCache.get(entry.agentId);
      if (agent === undefined) {
        agent = ctx.repos.agents.getById(entry.agentId);
        agentCache.set(entry.agentId, agent);
      }
      if (!agent) {
        return entry;
      }
      return {
        ...entry,
        agentSlug: entry.agentSlug ?? agent.slug,
        agentName: entry.agentName ?? agent.name,
      };
    });

    return TokenMetricsSummarySchema.parse({
      ...summary,
      byAgent: enrichedByAgent,
    });
  });
}
