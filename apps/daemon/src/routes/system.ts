import type { FastifyInstance } from 'fastify';
import { discoverLocalCliAgents } from '@myaioffice/core';
import { CliBackendStatusSchema } from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';

const CliBackendStatusListSchema = CliBackendStatusSchema.array();

/** Registers system introspection routes (local CLI agent backend discovery). */
export function registerSystemRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/system/cli-backends', async () => {
    const backends = ctx.discoverCliBackends
      ? await ctx.discoverCliBackends()
      : await discoverLocalCliAgents();
    return CliBackendStatusListSchema.parse(backends);
  });
}
