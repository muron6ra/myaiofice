import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateAgentInputSchema,
  UpdateAgentInputSchema,
  type AgentProfile,
} from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';
import {
  conflictError,
  isSqliteConstraintError,
  notFoundError,
  parseBody,
  parseQuery,
} from './http-helpers.js';

const ListAgentsQuerySchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  activeOnly: z.enum(['true', 'false']).optional(),
});

function broadcastAgentUpdated(ctx: DaemonContext, agent: AgentProfile): void {
  ctx.streamHub.broadcast({
    type: 'agent_updated',
    projectId: agent.projectId ?? 'global',
    agent,
  });
}

/** Registers REST endpoints for listing, creating, hot-swapping, and deleting AI agents. */
export function registerAgentRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/agents', async (request) => {
    const query = parseQuery(ListAgentsQuerySchema, request.query);
    const opts =
      query.activeOnly !== undefined ? { activeOnly: query.activeOnly === 'true' } : undefined;

    if (query.projectId !== undefined) {
      const targetProjectId =
        query.projectId === 'global' || query.projectId === 'null' ? null : query.projectId;
      return ctx.repos.agents.listForProject(targetProjectId, opts);
    }

    // Return all global and project-scoped agents without duplicates.
    const byId = new Map<string, AgentProfile>();
    for (const agent of ctx.repos.agents.listForProject(null, opts)) {
      byId.set(agent.id, agent);
    }
    for (const project of ctx.repos.projects.list()) {
      for (const agent of ctx.repos.agents.listForProject(project.id, opts)) {
        byId.set(agent.id, agent);
      }
    }
    return [...byId.values()];
  });

  app.post('/api/agents', async (request, reply) => {
    const input = parseBody(CreateAgentInputSchema, request.body);

    if (input.projectId !== null && !ctx.repos.projects.getById(input.projectId)) {
      throw notFoundError(`Project "${input.projectId}" not found`);
    }

    const duplicate = ctx.repos.agents
      .listForProject(input.projectId)
      .some((existing) => existing.projectId === input.projectId && existing.slug === input.slug);
    if (duplicate) {
      throw conflictError(`Agent with slug "${input.slug}" already exists in this scope`);
    }

    let created: AgentProfile;
    try {
      created = ctx.repos.agents.create(input);
    } catch (error) {
      if (isSqliteConstraintError(error, 'UNIQUE')) {
        throw conflictError(`Agent with slug "${input.slug}" already exists in this scope`);
      }
      throw error;
    }

    broadcastAgentUpdated(ctx, created);
    return reply.status(201).send(created);
  });

  app.patch<{ Params: { id: string } }>('/api/agents/:id', async (request) => {
    const patch = parseBody(UpdateAgentInputSchema, request.body);

    let updated: AgentProfile | null;
    try {
      updated = ctx.repos.agents.update(request.params.id, patch);
    } catch (error) {
      if (isSqliteConstraintError(error, 'UNIQUE')) {
        throw conflictError('An agent with that slug already exists in this scope');
      }
      throw error;
    }

    if (!updated) {
      throw notFoundError(`Agent "${request.params.id}" not found`);
    }

    broadcastAgentUpdated(ctx, updated);
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/agents/:id', async (request, reply) => {
    let deleted: boolean;
    try {
      deleted = ctx.repos.agents.delete(request.params.id);
    } catch (error) {
      if (isSqliteConstraintError(error, 'FOREIGN KEY')) {
        throw conflictError(
          `Cannot delete agent "${request.params.id}" because it is referenced by existing tasks or approvals`,
        );
      }
      throw error;
    }

    if (!deleted) {
      throw notFoundError(`Agent "${request.params.id}" not found`);
    }
    return reply.status(204).send();
  });
}
