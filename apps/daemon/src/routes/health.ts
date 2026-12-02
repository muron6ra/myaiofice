import type { FastifyInstance } from 'fastify';
import type { DaemonContext } from '../types.js';

/** Registers the daemon liveness and uptime health endpoint. */
export function registerHealthRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  const registeredAt = Date.now();

  app.get('/api/health', async () => {
    const startedAt = typeof ctx.startedAt === 'number' ? ctx.startedAt : registeredAt;

    return {
      status: 'ok' as const,
      version: '0.1.0',
      uptimeMs: Math.max(0, Date.now() - startedAt),
    };
  });
}
