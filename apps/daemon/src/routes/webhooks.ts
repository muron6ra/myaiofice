import type { FastifyInstance } from 'fastify';
import type { DaemonContext } from '../types.js';

/** Registers incoming webhook routes (e.g. Telegram bot inline approval callbacks). */
export function registerWebhookRoutes(app: FastifyInstance, ctx: DaemonContext): void {
  app.post('/api/webhooks/telegram', async (request, reply) => {
    const rawHeader = request.headers['x-telegram-bot-api-secret-token'];
    const secretHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    const result = await ctx.notifier.handleTelegramWebhook(request.body, secretHeader);
    if (!result.ok) {
      return reply.status(401).send(result);
    }
    return reply.status(200).send(result);
  });
}
