import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import {
  EmbeddingService,
  LlmGateway,
  McpHub,
  ModelRegistry,
  OfficeDatabase,
  OfficeOrchestrator,
  PolicyGate,
  SecretRedactor,
  createRepositories,
  type Repositories,
} from '@myaioffice/core';
import { loadDaemonConfig } from './config.js';
import { OfficeNotifier } from './notifications/notifier.js';
import { registerRoutes } from './routes/index.js';
import type { DaemonConfig, DaemonContext, NotifierInterface } from './types.js';
import { StreamHub } from './ws/stream-hub.js';

/** Configuration and injectable runtime dependencies for `createDaemonServer`. */
export interface CreateDaemonServerOptions {
  config?: Partial<DaemonConfig>;
  modelRegistry?: ModelRegistry;
  llmGateway?: LlmGateway;
  embeddingService?: EmbeddingService;
  mcpHub?: McpHub;
  notifier?: NotifierInterface;
  runCrashRecoveryOnStart?: boolean;
  logger?: boolean;
}

/** Running daemon server handle exposing Fastify instance, shared context, and lifecycle controls. */
export interface DaemonServerHandle {
  app: FastifyInstance;
  context: DaemonContext;
  start(): Promise<{ address: string; port: number }>;
  close(): Promise<void>;
}

function isLocalhostHostHeader(rawHost: string | string[] | undefined): boolean {
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (typeof host !== 'string') {
    return false;
  }
  const normalized = host.trim().toLowerCase();
  if (/^\[::1\](?::\d{1,5})?$/.test(normalized)) {
    return true;
  }
  return /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(normalized);
}

function registerEnabledMcpServers(repos: Repositories, mcpHub: McpHub): void {
  const seenIds = new Set<string>();
  const registerList = (projectId: string | null) => {
    for (const server of repos.mcp.listForProject(projectId, { enabledOnly: true })) {
      if (seenIds.has(server.id)) {
        continue;
      }
      seenIds.add(server.id);
      mcpHub.registerServer(server);
    }
  };

  registerList(null);
  for (const project of repos.projects.list()) {
    registerList(project.id);
  }
}

/**
 * Bootstraps the complete MyAiOffice local daemon: SQLite database, repositories,
 * LLM gateway, MCP hub, PolicyGate, SecretRedactor, StreamHub, OfficeNotifier,
 * OfficeOrchestrator, Fastify CORS + WebSocket + REST plugins, and crash recovery.
 */
export async function createDaemonServer(
  options: CreateDaemonServerOptions = {},
): Promise<DaemonServerHandle> {
  const config = loadDaemonConfig(options.config);
  const db = new OfficeDatabase(config.dbPath);

  let app: FastifyInstance | null = null;
  let mcpHub: McpHub | null = null;
  let streamHub: StreamHub | null = null;
  let orchestrator: (OfficeOrchestrator & { shutdown?: () => Promise<void> | void }) | null = null;
  let unsubscribeOrchestrator: (() => void) | null = null;
  let closePromise: Promise<void> | null = null;
  let listeningInfo: { address: string; port: number } | null = null;

  const cleanup = async (): Promise<void> => {
    unsubscribeOrchestrator?.();
    unsubscribeOrchestrator = null;

    streamHub?.closeAll();

    try {
      await orchestrator?.shutdown?.();
    } finally {
      try {
        await mcpHub?.closeAll();
      } finally {
        try {
          if (app) {
            await app.close();
          }
        } finally {
          db.close();
        }
      }
    }
  };

  try {
    const repos = createRepositories(db);
    const secretRedactor = new SecretRedactor();
    const policyGate = new PolicyGate({ dbPath: config.dbPath });
    const modelRegistry = options.modelRegistry ?? new ModelRegistry();
    const llmGateway =
      options.llmGateway ??
      new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry,
      });
    const embeddingService =
      options.embeddingService ??
      new EmbeddingService({
        modelRegistry,
      });

    mcpHub =
      options.mcpHub ??
      new McpHub({
        mcpRepo: repos.mcp,
        policyGate,
        approvalRepo: repos.approvals,
        secretRedactor,
      });

    registerEnabledMcpServers(repos, mcpHub);

    streamHub = new StreamHub();
    app = Fastify({
      logger: options.logger ?? false,
    });

    const createdOrchestrator = new OfficeOrchestrator({
      db,
      repos,
      llmGateway,
      embeddingService,
      mcpHub,
      policyGate,
      secretRedactor,
      streaming: true,
      dbPath: config.dbPath,
    });
    orchestrator = createdOrchestrator;

    const fastifyApp = app;
    const notifier: NotifierInterface =
      options.notifier ??
      new OfficeNotifier({
        initialConfig: config.initialNotifications,
        secretRedactor,
        resolveProjectChatId: (projectId) => repos.projects.getById(projectId)?.telegramChatId,
        onApprovalAction: (approvalId, approved, reviewerNote) =>
          createdOrchestrator.resumeAfterApproval({
            approvalId,
            approved,
            reviewerNote,
          }),
        onError: (message) => {
          fastifyApp.log.warn(message);
        },
      });

    const activeStreamHub = streamHub;
    unsubscribeOrchestrator = createdOrchestrator.onEvent((event) => {
      activeStreamHub.broadcast(event);
      const projectName = repos.projects.getById(event.projectId)?.name;
      void notifier.notifyEvent(event, { projectName }).catch(() => {});
    });

    await app.register(cors, {
      origin: config.corsOrigins,
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    });

    await app.register(websocket);

    app.get(
      '/ws',
      {
        websocket: true,
        preValidation: async (request, reply) => {
          const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
          if (!isTestEnv && !isLocalhostHostHeader(request.headers.host)) {
            return reply.code(403).send({ error: 'Forbidden WebSocket host' });
          }

          const rawOrigin = request.headers.origin;
          const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
          if (
            origin !== undefined &&
            !config.corsOrigins.includes('*') &&
            !config.corsOrigins.includes(origin)
          ) {
            return reply.code(403).send({ error: 'Forbidden WebSocket origin' });
          }
        },
      },
      (socket) => {
        activeStreamHub.registerSocket(socket);
      },
    );

    const context: DaemonContext = {
      config,
      db,
      repos,
      orchestrator: createdOrchestrator,
      mcpHub,
      streamHub,
      notifier,
      startedAt: Date.now(),
    };

    await registerRoutes(app, context);

    if (options.runCrashRecoveryOnStart !== false) {
      await createdOrchestrator.recoverOnStartup();
    }

    const close = (): Promise<void> => {
      if (!closePromise) {
        closePromise = cleanup();
      }
      return closePromise;
    };

    const start = async (): Promise<{ address: string; port: number }> => {
      if (closePromise) {
        throw new Error('Cannot start daemon server after close() has been called');
      }
      if (listeningInfo) {
        return listeningInfo;
      }

      const address = await fastifyApp.listen({
        host: config.host,
        port: config.port,
      });
      const rawAddress = fastifyApp.server.address();
      const port =
        rawAddress && typeof rawAddress === 'object' ? rawAddress.port : config.port;
      listeningInfo = { address, port };
      return listeningInfo;
    };

    return {
      app,
      context,
      start,
      close,
    };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}
