import type { FastifyInstance } from 'fastify';
import type { DaemonContext } from '../types.js';
import { registerAgentRoutes } from './agents.js';
import { registerApprovalRoutes } from './approvals.js';
import { registerHealthRoutes } from './health.js';
import { HttpError, installRouteErrorHandler } from './http-helpers.js';
import { registerMcpRoutes } from './mcp.js';
import { registerMetricsRoutes } from './metrics.js';
import { registerProjectRoutes } from './projects.js';
import { registerSettingsRoutes } from './settings.js';
import { registerSystemRoutes } from './system.js';
import { registerTaskRoutes } from './tasks.js';
import { registerThreadRoutes } from './threads.js';
import { registerWebhookRoutes } from './webhooks.js';

export { HttpError };

/**
 * Registers all canonical REST API endpoints and consistent error handling
 * onto the given Fastify server instance.
 */
export async function registerRoutes(app: FastifyInstance, ctx: DaemonContext): Promise<void> {
  installRouteErrorHandler(app);

  registerHealthRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerAgentRoutes(app, ctx);
  registerMcpRoutes(app, ctx);
  registerThreadRoutes(app, ctx);
  registerTaskRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
  registerMetricsRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerSystemRoutes(app, ctx);
  registerWebhookRoutes(app, ctx);
}
