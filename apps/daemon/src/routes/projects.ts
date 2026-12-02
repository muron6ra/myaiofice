import type { FastifyInstance } from 'fastify';
import { CreateProjectInputSchema, UpdateProjectInputSchema } from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';
import {
  conflictError,
  isSqliteConstraintError,
  notFoundError,
  parseBody,
} from './http-helpers.js';

/** Registers REST endpoints for managing registered local Git projects. */
export function registerProjectRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/projects', async () => {
    return ctx.repos.projects.list();
  });

  app.post('/api/projects', async (request, reply) => {
    const input = parseBody(CreateProjectInputSchema, request.body);

    const existing = ctx.repos.projects.getByRootPath(input.rootPath);
    if (existing) {
      throw conflictError(`Project with rootPath "${input.rootPath}" already exists`);
    }

    let project;
    try {
      project = ctx.repos.projects.create(input);
    } catch (error) {
      if (isSqliteConstraintError(error, 'UNIQUE')) {
        throw conflictError(`Project with rootPath "${input.rootPath}" already exists`);
      }
      throw error;
    }

    if (ctx.repos.agents.listForProject(project.id).length === 0) {
      ctx.repos.agents.seedDefaultAgents(project.id);
    }

    return reply.status(201).send(project);
  });

  app.patch<{ Params: { id: string } }>('/api/projects/:id', async (request) => {
    const patch = parseBody(UpdateProjectInputSchema, request.body);
    const updated = ctx.repos.projects.update(request.params.id, patch);
    if (!updated) {
      throw notFoundError(`Project "${request.params.id}" not found`);
    }
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (request, reply) => {
    const deleted = ctx.repos.projects.delete(request.params.id);
    if (!deleted) {
      throw notFoundError(`Project "${request.params.id}" not found`);
    }
    return reply.status(204).send();
  });
}
