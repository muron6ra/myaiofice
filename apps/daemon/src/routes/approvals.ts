import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  APPROVAL_STATUSES,
  ResolveApprovalInputSchema,
  nonEmptyTrimmedSchema,
  type ApprovalRequest,
} from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';
import { conflictError, notFoundError, parseBody, parseQuery } from './http-helpers.js';

const ListApprovalsQuerySchema = z.object({
  projectId: nonEmptyTrimmedSchema.optional(),
  status: z.enum([...APPROVAL_STATUSES, 'ALL']).optional(),
});

/** Registers REST endpoints for querying and resolving PolicyGate approval requests. */
export function registerApprovalRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/approvals', async (request) => {
    const query = parseQuery(ListApprovalsQuerySchema, request.query);

    if (!query.status || query.status === 'PENDING') {
      return ctx.repos.approvals.listPending(query.projectId);
    }

    const tasks = query.projectId
      ? ctx.repos.tasks.listByProject(query.projectId)
      : ctx.repos.projects.list().flatMap((project) => ctx.repos.tasks.listByProject(project.id));

    const results: ApprovalRequest[] = [];
    for (const task of tasks) {
      for (const approval of ctx.repos.approvals.listByTask(task.id)) {
        if (query.status === 'ALL' || approval.status === query.status) {
          results.push(approval);
        }
      }
    }

    return results.sort((a, b) => a.createdAt - b.createdAt);
  });

  app.post<{ Params: { id: string } }>('/api/approvals/:id/resolve', async (request) => {
    const input = parseBody(ResolveApprovalInputSchema, request.body);
    const existing = ctx.repos.approvals.getById(request.params.id);
    if (!existing) {
      throw notFoundError(`ApprovalRequest "${request.params.id}" not found`);
    }
    if (existing.status !== 'PENDING') {
      throw conflictError(`Approval request "${existing.id}" is already ${existing.status}`);
    }

    try {
      return await ctx.orchestrator.resumeAfterApproval({
        approvalId: existing.id,
        approved: input.approved,
        reviewerNote: input.reviewerNote,
      });
    } catch (error) {
      if (error instanceof Error && error.name !== 'PolicyDeniedError') {
        if (error.message.includes('already')) {
          throw conflictError(error.message);
        }
        if (error.message.includes('not found')) {
          throw notFoundError(error.message);
        }
      }
      throw error;
    }
  });
}
