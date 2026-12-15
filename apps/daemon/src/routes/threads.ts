import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateThreadInputSchema,
  MessageVisibilitySchema,
  PostMessageInputSchema,
  nonEmptyTrimmedSchema,
  type MessageVisibility,
} from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';
import { notFoundError, parseBody, parseQuery } from './http-helpers.js';

const ListThreadsQuerySchema = z.object({
  projectId: nonEmptyTrimmedSchema,
});

const ListMessagesQuerySchema = z.object({
  visibility: z
    .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).nonempty()])
    .optional(),
  limit: z.coerce.number().int().nonnegative().optional(),
  afterMessageId: nonEmptyTrimmedSchema.optional(),
});

function parseVisibilityFilter(
  raw: string | string[] | undefined,
): MessageVisibility | MessageVisibility[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const tokens = (Array.isArray(raw) ? raw : [raw])
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (tokens.length === 0) {
    return undefined;
  }
  const validated = tokens.map((token) => MessageVisibilitySchema.parse(token));
  return validated.length === 1 ? validated[0]! : validated;
}

/** Registers REST endpoints for project chat threads and orchestrator-backed messaging. */
export function registerThreadRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/threads', async (request) => {
    const { projectId } = parseQuery(ListThreadsQuerySchema, request.query);
    return ctx.repos.threads.listByProject(projectId);
  });

  app.post('/api/threads', async (request, reply) => {
    const input = parseBody(CreateThreadInputSchema, request.body);

    if (!ctx.repos.projects.getById(input.projectId)) {
      throw notFoundError(`Project "${input.projectId}" not found`);
    }

    const thread = ctx.repos.threads.create(input);
    return reply.status(201).send(thread);
  });

  app.get<{ Params: { id: string } }>('/api/threads/:id/messages', async (request) => {
    const thread = ctx.repos.threads.getById(request.params.id);
    if (!thread) {
      throw notFoundError(`Thread "${request.params.id}" not found`);
    }

    const query = parseQuery(ListMessagesQuerySchema, request.query);
    const visibility = parseVisibilityFilter(query.visibility);

    try {
      return ctx.repos.messages.listByThread(thread.id, {
        ...(visibility !== undefined ? { visibility } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.afterMessageId !== undefined ? { afterMessageId: query.afterMessageId } : {}),
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('Cursor message')) {
        throw notFoundError(error.message);
      }
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>('/api/threads/:id/messages', async (request, reply) => {
    const input = parseBody(PostMessageInputSchema, request.body);
    const thread = ctx.repos.threads.getById(request.params.id);
    if (!thread) {
      throw notFoundError(`Thread "${request.params.id}" not found`);
    }

    const result = await ctx.orchestrator.handleUserMessage({
      projectId: thread.projectId,
      threadId: thread.id,
      content: input.content,
      targetAgentSlug: input.targetAgentSlug,
      circuitBreakerMode: input.circuitBreakerMode,
      localOnly: input.localOnly,
    });

    return reply.status(201).send({
      message: result.userMessage,
      taskRun: result.taskRun ?? null,
    });
  });
}
