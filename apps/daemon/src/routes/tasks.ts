import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  UpdateTaskCircuitBreakerInputSchema,
  nonEmptyTrimmedSchema,
} from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';
import { notFoundError, parseBody, parseQuery } from './http-helpers.js';

const ListTasksQuerySchema = z.object({
  projectId: nonEmptyTrimmedSchema,
});

/** Registers REST endpoints for inspecting tasks, toggling circuit breakers, and viewing diffs. */
export function registerTaskRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/tasks', async (request) => {
    const { projectId } = parseQuery(ListTasksQuerySchema, request.query);
    return ctx.repos.tasks.listByProject(projectId);
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (request) => {
    const taskRun = ctx.repos.tasks.getTask(request.params.id);
    if (!taskRun) {
      throw notFoundError(`TaskRun "${request.params.id}" not found`);
    }
    const subtasks = ctx.repos.tasks.listSubtasks(taskRun.id);
    return { taskRun, subtasks };
  });

  app.patch<{ Params: { id: string } }>('/api/tasks/:id/circuit-breaker', async (request) => {
    const patch = parseBody(UpdateTaskCircuitBreakerInputSchema, request.body);
    const existing = ctx.repos.tasks.getTask(request.params.id);
    if (!existing) {
      throw notFoundError(`TaskRun "${request.params.id}" not found`);
    }

    return await ctx.orchestrator.updateCircuitBreaker(existing.id, patch);
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id/diff', async (request) => {
    const existing = ctx.repos.tasks.getTask(request.params.id);
    if (!existing) {
      throw notFoundError(`TaskRun "${request.params.id}" not found`);
    }

    return await ctx.orchestrator.getTaskDiff(existing.id);
  });
}
