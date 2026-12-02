import type { FastifyInstance } from 'fastify';
import {
  NotificationSettingsSchema,
  UpdateNotificationSettingsInputSchema,
} from '@myaioffice/shared';
import type { DaemonContext } from '../types.js';
import { parseBody } from './http-helpers.js';

/** Registers REST endpoints for reading and updating redacted notification settings. */
export function registerSettingsRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.get('/api/settings/notifications', async () => {
    return NotificationSettingsSchema.parse(ctx.notifier.getSettings());
  });

  app.patch('/api/settings/notifications', async (request) => {
    const input = parseBody(UpdateNotificationSettingsInputSchema, request.body);
    const updated = ctx.notifier.updateSettings(input);
    return NotificationSettingsSchema.parse(updated);
  });
}
