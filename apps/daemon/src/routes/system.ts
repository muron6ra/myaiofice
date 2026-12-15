import type { FastifyInstance } from 'fastify';
import { discoverLocalCliAgents, discoverOllamaModels } from '@myaioffice/core';
import { CliBackendStatusSchema, OllamaDiscoveryResultSchema } from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';

const CliBackendStatusListSchema = CliBackendStatusSchema.array();

/** Registers system introspection routes (local CLI agent and Ollama discovery). */
export function registerSystemRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/system/cli-backends', async () => {
    const backends = ctx.discoverCliBackends
      ? await ctx.discoverCliBackends()
      : await discoverLocalCliAgents();
    return CliBackendStatusListSchema.parse(backends);
  });

  app.get('/api/system/ollama-models', async () => {
    const result = ctx.discoverOllamaModels
      ? await ctx.discoverOllamaModels()
      : await discoverOllamaModels();
    return OllamaDiscoveryResultSchema.parse(result);
  });
}
