import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CreateMcpServerInputSchema, UpdateMcpServerInputSchema } from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';
import { notFoundError, parseBody, parseQuery } from './http-helpers.js';

const ListMcpQuerySchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  enabledOnly: z.enum(['true', 'false']).optional(),
});

async function invalidateMcpHubServer(ctx: DaemonContext, serverId: string): Promise<void> {
  if (!ctx.mcpHub) {
    return;
  }
  if (typeof ctx.mcpHub.unregisterServer === 'function') {
    await ctx.mcpHub.unregisterServer(serverId).catch(() => {});
  } else if (typeof ctx.mcpHub.disconnectServer === 'function') {
    await ctx.mcpHub.disconnectServer(serverId).catch(() => {});
  }
}

/** Registers REST endpoints for managing MCP server configurations and refreshing McpHub. */
export function registerMcpRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/mcp-servers', async (request) => {
    const query = parseQuery(ListMcpQuerySchema, request.query);
    const projectId =
      query.projectId === undefined || query.projectId === 'global' || query.projectId === 'null'
        ? null
        : query.projectId;
    const opts =
      query.enabledOnly !== undefined ? { enabledOnly: query.enabledOnly === 'true' } : undefined;

    return ctx.repos.mcp.listForProject(projectId, opts);
  });

  app.post('/api/mcp-servers', async (request, reply) => {
    const input = parseBody(CreateMcpServerInputSchema, request.body);

    if (input.projectId !== null && !ctx.repos.projects.getById(input.projectId)) {
      throw notFoundError(`Project "${input.projectId}" not found`);
    }

    const created = ctx.repos.mcp.create(input);
    if (created.enabled && typeof ctx.mcpHub?.registerServer === 'function') {
      ctx.mcpHub.registerServer(created);
    }
    return reply.status(201).send(created);
  });

  app.patch<{ Params: { id: string } }>('/api/mcp-servers/:id', async (request) => {
    const patch = parseBody(UpdateMcpServerInputSchema, request.body);
    const updated = ctx.repos.mcp.update(request.params.id, patch);
    if (!updated) {
      throw notFoundError(`MCP server "${request.params.id}" not found`);
    }

    if (updated.enabled) {
      if (typeof ctx.mcpHub?.disconnectServer === 'function') {
        await ctx.mcpHub.disconnectServer(updated.id).catch(() => {});
      }
      if (typeof ctx.mcpHub?.registerServer === 'function') {
        ctx.mcpHub.registerServer(updated);
      }
    } else {
      await invalidateMcpHubServer(ctx, updated.id);
    }
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/mcp-servers/:id', async (request, reply) => {
    const deleted = ctx.repos.mcp.delete(request.params.id);
    if (!deleted) {
      throw notFoundError(`MCP server "${request.params.id}" not found`);
    }

    await invalidateMcpHubServer(ctx, request.params.id);
    return reply.status(204).send();
  });
}
