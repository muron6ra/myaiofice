import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, TaskRun, WsServerEvent } from '@myaioffice/shared';
import { loadDaemonConfig } from '../src/config.js';
import { OfficeNotifier } from '../src/notifications/notifier.js';
import { createDaemonServer } from '../src/server.js';
import type { WebSocketLike } from '../src/types.js';
import { StreamHub } from '../src/ws/stream-hub.js';

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  closedWith: Array<{ code?: number; reason?: string }> = [];
  throwOnSend = false;

  send(data: string): void {
    if (this.throwOnSend) {
      throw new Error('socket write failure');
    }
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith.push({ code, reason });
    this.readyState = 3;
    this.emit('close');
  }

  receiveClientPayload(payload: unknown): void {
    const encoded = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.emit('message', encoded);
  }
}

function makeTaskRun(overrides: Partial<TaskRun> = {}): TaskRun {
  return {
    id: 'task-1',
    projectId: 'proj-1',
    threadId: 'thread-1',
    goal: 'Implement auth flow',
    status: 'RUNNING',
    taskBranch: 'task/auth',
    baseBranch: 'main',
    workingState: {},
    cbConfig: {
      mode: 'enabled',
      maxBudgetUsd: 2,
      maxTurns: 40,
      maxDiscussionRounds: 6,
      maxIdenticalFailures: 3,
    },
    spentUsd: 0.12,
    turnCount: 3,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'appr-42',
    taskRunId: 'task-1',
    subtaskId: 'sub-1',
    agentId: 'agent-backend',
    actionKind: 'git_push',
    payload: {
      command: 'git push origin task/auth',
      reason: 'Push feature branch for review',
    },
    status: 'PENDING',
    reviewerNote: null,
    createdAt: 1_700_000_010_000,
    resolvedAt: null,
    ...overrides,
  };
}

function makeTaskEvent(projectId: string, status: TaskRun['status'] = 'RUNNING'): WsServerEvent {
  return {
    type: 'task_state_changed',
    projectId,
    taskRun: makeTaskRun({ projectId, status }),
  };
}

describe('loadDaemonConfig', () => {
  const savedEnv = {
    MYAIOFFICE_HOST: process.env.MYAIOFFICE_HOST,
    MYAIOFFICE_PORT: process.env.MYAIOFFICE_PORT,
    MYAIOFFICE_DB_PATH: process.env.MYAIOFFICE_DB_PATH,
  };

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  });

  it('returns canonical defaults when environment variables are unset', () => {
    delete process.env.MYAIOFFICE_HOST;
    delete process.env.MYAIOFFICE_PORT;
    delete process.env.MYAIOFFICE_DB_PATH;

    const config = loadDaemonConfig();

    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(4310);
    expect(config.dbPath).toBe(path.join(os.homedir(), '.myaioffice', 'ai-office.db'));
    expect(config.corsOrigins).toEqual(['http://127.0.0.1:3000', 'http://localhost:3000']);
  });

  it('applies environment variables and honors explicit overrides including port 0', () => {
    process.env.MYAIOFFICE_HOST = '0.0.0.0';
    process.env.MYAIOFFICE_PORT = '4999';
    process.env.MYAIOFFICE_DB_PATH = '/tmp/custom-office.db';

    const fromEnv = loadDaemonConfig();
    expect(fromEnv.host).toBe('0.0.0.0');
    expect(fromEnv.port).toBe(4999);
    expect(fromEnv.dbPath).toBe('/tmp/custom-office.db');

    const overridden = loadDaemonConfig({
      port: 0,
      dbPath: ':memory:',
      corsOrigins: ['http://127.0.0.1:4000'],
    });
    expect(overridden.host).toBe('0.0.0.0');
    expect(overridden.port).toBe(0);
    expect(overridden.dbPath).toBe(':memory:');
    expect(overridden.corsOrigins).toEqual(['http://127.0.0.1:4000']);
  });
});

describe('StreamHub', () => {
  it('delivers all events to unsubscribed clients and enforces strict filtering after subscribe_project', () => {
    const hub = new StreamHub();
    const globalClient = new FakeWebSocket();
    const proj1Client = new FakeWebSocket();

    hub.registerSocket(globalClient);
    hub.registerSocket(proj1Client);
    expect(hub.getClientCount()).toBe(2);

    proj1Client.receiveClientPayload({ type: 'subscribe_project', projectId: 'proj-1' });
    proj1Client.receiveClientPayload({ type: 'subscribe_project', projectId: 'proj-2' });

    const ev1 = makeTaskEvent('proj-1', 'RUNNING');
    const ev2 = makeTaskEvent('proj-2', 'COMPLETED');
    const ev3 = makeTaskEvent('proj-3', 'FAILED');

    hub.broadcast(ev1);
    hub.broadcast(ev2);
    hub.broadcast(ev3);

    expect(globalClient.sent).toHaveLength(3);
    expect(proj1Client.sent).toHaveLength(2);
    expect(proj1Client.sent.map((raw) => JSON.parse(raw).projectId)).toEqual(['proj-1', 'proj-2']);

    proj1Client.receiveClientPayload({ type: 'unsubscribe_project', projectId: 'proj-1' });
    hub.broadcast(ev1);
    hub.broadcast(ev2);

    expect(proj1Client.sent).toHaveLength(3);
    expect(JSON.parse(proj1Client.sent[2]!).projectId).toBe('proj-2');
  });

  it('delivers global projectId events to all open sockets regardless of subscribedProjects filter', () => {
    const hub = new StreamHub();
    const globalListener = new FakeWebSocket();
    const subscribedClient = new FakeWebSocket();

    hub.registerSocket(globalListener);
    hub.registerSocket(subscribedClient);

    subscribedClient.receiveClientPayload({ type: 'subscribe_project', projectId: 'proj-1' });

    const globalAgentEvent: WsServerEvent = {
      type: 'agent_updated',
      projectId: 'global',
      agent: {
        id: 'agent-global-1',
        projectId: null,
        slug: '@reviewer',
        name: 'Global Reviewer',
        roleKind: 'specialist',
        systemPrompt: 'Review code carefully.',
        provider: 'openai',
        model: 'gpt-4o',
        temperature: 0.2,
        maxContextTokens: 16000,
        builtinTools: ['read_file'],
        mcpServerIds: [],
        isActive: true,
      },
    };

    hub.broadcast(globalAgentEvent);

    expect(globalListener.sent).toHaveLength(1);
    expect(subscribedClient.sent).toHaveLength(1);
    expect(JSON.parse(subscribedClient.sent[0]!)).toEqual(globalAgentEvent);
  });

  it('responds with pong to ping commands (including Buffer payloads)', () => {
    const hub = new StreamHub();
    const client = new FakeWebSocket();
    hub.registerSocket(client);

    client.receiveClientPayload({ type: 'ping', timestamp: 987654 });
    client.emit('message', Buffer.from(JSON.stringify({ type: 'ping' }), 'utf8'));

    expect(client.sent).toHaveLength(2);
    expect(JSON.parse(client.sent[0]!)).toEqual({ type: 'pong', timestamp: 987654 });

    const secondPong = JSON.parse(client.sent[1]!) as { type: string; timestamp: number };
    expect(secondPong.type).toBe('pong');
    expect(typeof secondPong.timestamp).toBe('number');
    expect(secondPong.timestamp).toBeGreaterThan(0);
  });

  it('replies with an error frame on malformed JSON or invalid commands without crashing socket', () => {
    const hub = new StreamHub();
    const client = new FakeWebSocket();
    hub.registerSocket(client);

    client.emit('message', '{not-valid-json');
    client.receiveClientPayload({ type: 'subscribe_project', projectId: '' });
    client.receiveClientPayload({ type: 'unknown_cmd' });

    expect(client.sent).toHaveLength(3);
    for (const frame of client.sent) {
      expect(JSON.parse(frame)).toEqual({
        type: 'error',
        error: 'Invalid WebSocket command',
      });
    }

    // Socket remains healthy and continues processing valid commands
    client.receiveClientPayload({ type: 'subscribe_project', projectId: 'proj-1' });
    hub.broadcast(makeTaskEvent('proj-1', 'COMPLETED'));
    expect(client.sent).toHaveLength(4);
    expect(JSON.parse(client.sent[3]!).type).toBe('task_state_changed');
  });

  it('removes closed, errored, and failed-send sockets and closes all on closeAll()', () => {
    const hub = new StreamHub();
    const closedByEvent = new FakeWebSocket();
    const errored = new FakeWebSocket();
    const brokenSend = new FakeWebSocket();
    const healthy = new FakeWebSocket();

    hub.registerSocket(closedByEvent);
    hub.registerSocket(errored);
    hub.registerSocket(brokenSend);
    hub.registerSocket(healthy);
    expect(hub.getClientCount()).toBe(4);

    closedByEvent.emit('close');
    errored.emit('error', new Error('reset'));
    expect(hub.getClientCount()).toBe(2);

    brokenSend.throwOnSend = true;
    hub.broadcast(makeTaskEvent('proj-1', 'RUNNING'));

    expect(hub.getClientCount()).toBe(1);
    expect(healthy.sent).toHaveLength(1);

    hub.closeAll();
    expect(hub.getClientCount()).toBe(0);
    expect(healthy.closedWith).toHaveLength(1);
    expect(healthy.readyState).toBe(3);
  });

  it('integrates with Fastify @fastify/websocket sockets via injectWS', async () => {
    const app = Fastify();
    const hub = new StreamHub();
    await app.register(websocket);
    app.get('/ws', { websocket: true }, (socket) => {
      hub.registerSocket(socket);
    });
    await app.ready();

    const ws = await app.injectWS('/ws');
    try {
      expect(hub.getClientCount()).toBe(1);

      const pongPromise = new Promise<string>((resolve) => {
        ws.once('message', (data: Buffer) => resolve(data.toString('utf8')));
      });
      ws.send(JSON.stringify({ type: 'ping', timestamp: 4242 }));
      expect(JSON.parse(await pongPromise)).toEqual({ type: 'pong', timestamp: 4242 });

      ws.send(JSON.stringify({ type: 'subscribe_project', projectId: 'proj-live' }));
      // Yield a microtask/tick so server receives subscribe_project before broadcast
      await new Promise((r) => setTimeout(r, 20));

      const eventPromise = new Promise<string>((resolve) => {
        ws.once('message', (data: Buffer) => resolve(data.toString('utf8')));
      });
      hub.broadcast(makeTaskEvent('proj-other', 'COMPLETED'));
      hub.broadcast(makeTaskEvent('proj-live', 'COMPLETED'));
      const received = JSON.parse(await eventPromise) as { projectId: string };
      expect(received.projectId).toBe('proj-live');
    } finally {
      ws.close();
      hub.closeAll();
      await app.close();
    }
  });
});

describe('OfficeNotifier', () => {
  it('redacts telegramBotToken in getSettings and supports partial updates', () => {
    const notifier = new OfficeNotifier({
      initialConfig: {
        telegramBotToken: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789',
        telegramChatId: '998877',
        webhookUrl: 'https://hooks.example.com/office',
        desktopNotificationsEnabled: true,
      },
    });

    const initial = notifier.getSettings();
    expect(initial).toEqual({
      telegramBotTokenConfigured: true,
      telegramChatId: '998877',
      webhookUrl: 'https://hooks.example.com/office',
      desktopNotificationsEnabled: true,
    });
    expect(JSON.stringify(initial)).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    expect('telegramBotToken' in initial).toBe(false);

    const updated = notifier.updateSettings({
      telegramBotToken: null,
      desktopNotificationsEnabled: false,
    });
    expect(updated).toEqual({
      telegramBotTokenConfigured: false,
      telegramChatId: '998877',
      webhookUrl: 'https://hooks.example.com/office',
      desktopNotificationsEnabled: false,
    });

    expect(() => notifier.updateSettings({ webhookUrl: 'not-a-valid-url' })).toThrow();
  });

  it('dispatches Telegram inline keyboard, generic webhook, and desktop notification on approval_created', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const desktopMock = vi.fn();

    const botToken = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789';
    const notifier = new OfficeNotifier({
      initialConfig: {
        telegramBotToken: botToken,
        telegramChatId: 'global-chat-1',
        webhookUrl: 'https://hooks.example.com/notify',
        desktopNotificationsEnabled: true,
      },
      fetchImpl: fetchMock,
      desktopNotifierFn: desktopMock,
    });

    const approval = makeApproval({
      id: 'appr-99',
      payload: {
        command: 'API_KEY="super-secret-value" git push origin task/auth',
        reason: 'Needs approval to push',
      },
    });
    const event: WsServerEvent = {
      type: 'approval_created',
      projectId: 'proj-1',
      approval,
    };

    await notifier.notifyEvent(event, { projectName: 'MyAiOffice' });

    expect(desktopMock).toHaveBeenCalledTimes(1);
    expect(desktopMock.mock.calls[0]![0]).toMatchObject({
      eventType: 'approval_created',
      projectId: 'proj-1',
      projectName: 'MyAiOffice',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const calls = fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: init?.method,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    }));

    const webhookCall = calls.find((c) => c.url === 'https://hooks.example.com/notify');
    expect(webhookCall).toBeDefined();
    expect(webhookCall!.method).toBe('POST');
    expect(webhookCall!.body).toMatchObject({
      eventType: 'approval_created',
      projectId: 'proj-1',
      projectName: 'MyAiOffice',
    });
    expect(typeof webhookCall!.body.timestamp).toBe('number');
    expect(JSON.stringify(webhookCall!.body)).not.toContain('super-secret-value');

    const telegramCall = calls.find(
      (c) => c.url === `https://api.telegram.org/bot${botToken}/sendMessage`,
    );
    expect(telegramCall).toBeDefined();
    expect(telegramCall!.method).toBe('POST');
    expect(telegramCall!.body.chat_id).toBe('global-chat-1');
    expect(String(telegramCall!.body.text)).toContain('`git_push`');
    expect(JSON.stringify(telegramCall!.body.text)).not.toContain('super-secret-value');
    expect(telegramCall!.body.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: '✅ Onayla', callback_data: 'approve:appr-99' },
          { text: '❌ Reddet', callback_data: 'reject:appr-99' },
        ],
      ],
    });
  });

  it('triggers only on high-signal events and uses project-specific telegramChatId when available', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 200 }));
    const desktopMock = vi.fn();

    const notifier = new OfficeNotifier({
      initialConfig: {
        telegramBotToken: '987654321:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789',
        telegramChatId: 'global-chat',
        webhookUrl: 'https://hooks.example.com/notify',
        desktopNotificationsEnabled: true,
      },
      fetchImpl: fetchMock,
      desktopNotifierFn: desktopMock,
      resolveProjectChatId: (projectId) => (projectId === 'proj-special' ? 'proj-chat-77' : null),
    });

    // Low-signal events should be ignored
    await notifier.notifyEvent({
      type: 'token_delta',
      projectId: 'proj-special',
      threadId: 'th-1',
      agentId: 'ag-1',
      delta: 'hello',
    });
    await notifier.notifyEvent(makeTaskEvent('proj-special', 'RUNNING'));
    await notifier.notifyEvent(makeTaskEvent('proj-special', 'APPROVAL_REQUIRED'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(desktopMock).not.toHaveBeenCalled();

    // High-signal task state change should notify using project chat id and no inline keyboard
    await notifier.notifyEvent(makeTaskEvent('proj-special', 'CIRCUIT_BROKEN'), {
      projectName: 'Alpha',
    });

    expect(desktopMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const tgCall = fetchMock.mock.calls.find(([url]) => String(url).includes('api.telegram.org'));
    expect(tgCall).toBeDefined();
    const tgBody = JSON.parse(String(tgCall![1]?.body)) as Record<string, unknown>;
    expect(tgBody.chat_id).toBe('proj-chat-77');
    expect(tgBody.reply_markup).toBeUndefined();
  });

  it('never rejects notifyEvent when Telegram, webhook, or desktop channels fail and never leaks bot token', async () => {
    const errors: string[] = [];
    const botToken = '112233445:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789';
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(
      new Error(`request to https://api.telegram.org/bot${botToken}/sendMessage failed`),
    );
    const desktopMock = vi.fn(() => {
      throw new Error('desktop popup unavailable');
    });

    const notifier = new OfficeNotifier({
      initialConfig: {
        telegramBotToken: botToken,
        telegramChatId: 'chat-1',
        webhookUrl: 'https://hooks.example.com/fail',
        desktopNotificationsEnabled: true,
      },
      fetchImpl: fetchMock,
      desktopNotifierFn: desktopMock,
      onError: (msg) => errors.push(msg),
    });

    await expect(
      notifier.notifyEvent(makeTaskEvent('proj-1', 'FAILED'), { projectName: 'MyProject' }),
    ).resolves.toBeUndefined();

    expect(errors.length).toBeGreaterThan(0);
    for (const errMsg of errors) {
      expect(errMsg).not.toContain(botToken);
    }
  });

  it('scrubs captured botToken in dispatchTelegram even if token is cleared before async response/error', async () => {
    const errors: string[] = [];
    const customToken = 'custom-token-without-colon-pattern-xyz123';
    let rejectInFlight!: (err: Error) => void;
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectInFlight = reject;
        }),
    );

    const notifier = new OfficeNotifier({
      initialConfig: {
        telegramBotToken: customToken,
        telegramChatId: 'chat-1',
        desktopNotificationsEnabled: false,
      },
      fetchImpl: fetchMock,
      onError: (msg) => errors.push(msg),
    });

    const notifyPromise = notifier.notifyEvent(makeTaskEvent('proj-1', 'FAILED'), {
      projectName: 'MyProject',
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Clear token while fetch is still in flight
    notifier.updateSettings({ telegramBotToken: null });
    rejectInFlight(new Error(`failed calling https://api.telegram.org/bot${customToken}/sendMessage`));

    await expect(notifyPromise).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain(customToken);
    expect(errors[0]).toContain('[REDACTED]');
  });

  it('handles Telegram callback_query, text commands, and webhook secret verification', async () => {
    const onApprovalAction = vi.fn().mockResolvedValue(undefined);
    const notifier = new OfficeNotifier({
      initialConfig: {
        telegramWebhookSecret: 'top-secret-header',
      },
      onApprovalAction,
    });

    // Wrong or missing secret header is rejected
    const badSecretRes = await notifier.handleTelegramWebhook(
      { callback_query: { id: '1', data: 'approve:appr-1' } },
      'wrong-secret',
    );
    expect(badSecretRes).toEqual({ ok: false });
    expect(onApprovalAction).not.toHaveBeenCalled();

    // Valid callback_query approve
    const approveCbRes = await notifier.handleTelegramWebhook(
      {
        callback_query: {
          id: 'cb-1',
          from: { username: 'murat' },
          data: 'approve:appr-101',
        },
      },
      'top-secret-header',
    );
    expect(approveCbRes).toEqual({ ok: true, resolvedApprovalId: 'appr-101' });
    expect(onApprovalAction).toHaveBeenNthCalledWith(
      1,
      'appr-101',
      true,
      expect.stringContaining('murat'),
    );

    // Valid callback_query reject
    const rejectCbRes = await notifier.handleTelegramWebhook(
      {
        callback_query: {
          id: 'cb-2',
          data: 'reject:appr-202',
        },
      },
      'top-secret-header',
    );
    expect(rejectCbRes).toEqual({ ok: true, resolvedApprovalId: 'appr-202' });
    expect(onApprovalAction).toHaveBeenNthCalledWith(2, 'appr-202', false, expect.any(String));

    // Valid /approve and /reject text commands
    const textApproveRes = await notifier.handleTelegramWebhook(
      {
        message: {
          text: '/approve appr-303 ship it now',
          from: { username: 'alice' },
        },
      },
      'top-secret-header',
    );
    expect(textApproveRes).toEqual({ ok: true, resolvedApprovalId: 'appr-303' });
    expect(onApprovalAction).toHaveBeenNthCalledWith(3, 'appr-303', true, 'ship it now');

    const textRejectRes = await notifier.handleTelegramWebhook(
      {
        message: {
          text: '/reject appr-404 needs more tests',
        },
      },
      'top-secret-header',
    );
    expect(textRejectRes).toEqual({ ok: true, resolvedApprovalId: 'appr-404' });
    expect(onApprovalAction).toHaveBeenNthCalledWith(4, 'appr-404', false, 'needs more tests');

    // Malformed / unrelated update
    const unknownRes = await notifier.handleTelegramWebhook(
      { message: { text: 'hello bot' } },
      'top-secret-header',
    );
    expect(unknownRes).toEqual({ ok: false });
    expect(onApprovalAction).toHaveBeenCalledTimes(4);
  });

  it('fails closed when telegramWebhookSecret is unconfigured and enforces telegramChatId when configured', async () => {
    const onApprovalAction = vi.fn().mockResolvedValue(undefined);
    const unconfiguredNotifier = new OfficeNotifier({
      onApprovalAction,
    });

    await expect(
      unconfiguredNotifier.handleTelegramWebhook(
        { callback_query: { id: '1', data: 'approve:appr-1' } },
        undefined,
      ),
    ).resolves.toEqual({ ok: false });
    await expect(
      unconfiguredNotifier.handleTelegramWebhook(
        { callback_query: { id: '2', data: 'approve:appr-2' } },
        '',
      ),
    ).resolves.toEqual({ ok: false });
    expect(onApprovalAction).not.toHaveBeenCalled();

    const chatScopedNotifier = new OfficeNotifier({
      initialConfig: {
        telegramWebhookSecret: 'hook-secret',
        telegramChatId: '-100555',
      },
      onApprovalAction,
    });

    // Mismatched callback_query.message.chat.id is rejected
    await expect(
      chatScopedNotifier.handleTelegramWebhook(
        {
          callback_query: {
            id: 'cb-bad-chat',
            data: 'approve:appr-3',
            message: { chat: { id: -100999 } },
          },
        },
        'hook-secret',
      ),
    ).resolves.toEqual({ ok: false });

    // Mismatched message.chat.id is rejected
    await expect(
      chatScopedNotifier.handleTelegramWebhook(
        {
          message: {
            text: '/approve appr-4',
            chat: { id: -100888 },
          },
        },
        'hook-secret',
      ),
    ).resolves.toEqual({ ok: false });
    expect(onApprovalAction).not.toHaveBeenCalled();

    // Matching numeric chat.id in callback_query and message succeed
    await expect(
      chatScopedNotifier.handleTelegramWebhook(
        {
          callback_query: {
            id: 'cb-good-chat',
            data: 'approve:appr-5',
            message: { chat: { id: -100555 } },
          },
        },
        'hook-secret',
      ),
    ).resolves.toEqual({ ok: true, resolvedApprovalId: 'appr-5' });

    await expect(
      chatScopedNotifier.handleTelegramWebhook(
        {
          message: {
            text: '/reject appr-6 nope',
            chat: { id: '-100555' },
          },
        },
        'hook-secret',
      ),
    ).resolves.toEqual({ ok: true, resolvedApprovalId: 'appr-6' });
    expect(onApprovalAction).toHaveBeenCalledTimes(2);
  });
});

describe('createDaemonServer WS security & graceful shutdown', () => {
  it('fails closed on /ws when corsOrigins is empty, validates localhost Host when non-test, and calls orchestrator.shutdown before db.close', async () => {
    const handle = await createDaemonServer({
      config: {
        dbPath: ':memory:',
        port: 0,
        corsOrigins: [],
      },
      runCrashRecoveryOnStart: false,
    });

    try {
      // Browser Origin must be rejected when corsOrigins is empty
      const forbiddenOriginRes = await handle.app.inject({
        method: 'GET',
        url: '/ws',
        headers: {
          origin: 'http://127.0.0.1:3000',
        },
      });
      expect(forbiddenOriginRes.statusCode).toBe(403);
      expect(forbiddenOriginRes.json()).toEqual({ error: 'Forbidden WebSocket origin' });

      // Non-test Host header validation rejects non-localhost hosts with 403
      const prevVitest = process.env.VITEST;
      const prevNodeEnv = process.env.NODE_ENV;
      delete process.env.VITEST;
      process.env.NODE_ENV = 'production';
      try {
        const evilHostRes = await handle.app.inject({
          method: 'GET',
          url: '/ws',
          headers: {
            host: 'evil.example:4310',
          },
        });
        expect(evilHostRes.statusCode).toBe(403);
        expect(evilHostRes.json()).toEqual({ error: 'Forbidden WebSocket host' });

        // Allowed localhost hosts pass preValidation and proceed to WS upgrade check (400/non-403)
        for (const validHost of ['127.0.0.1:4310', 'localhost:4310', '[::1]:4310']) {
          const okHostRes = await handle.app.inject({
            method: 'GET',
            url: '/ws',
            headers: {
              host: validHost,
            },
          });
          expect(okHostRes.statusCode).not.toBe(403);
        }
      } finally {
        if (prevVitest === undefined) delete process.env.VITEST;
        else process.env.VITEST = prevVitest;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
      }

      // Shutdown unwinds orchestrator before app.close() and db.close()
      const events: string[] = [];
      const appCloseSpy = vi.spyOn(handle.app, 'close');
      (handle.context.orchestrator as unknown as { shutdown: () => Promise<void> }).shutdown = vi.fn(
        async () => {
          events.push(`shutdown:dbOpen=${String(handle.context.db.db.isOpen)}`);
          expect(appCloseSpy).not.toHaveBeenCalled();
        },
      );

      await handle.close();
      expect(events).toEqual(['shutdown:dbOpen=true']);
      expect(handle.context.db.db.isOpen).toBe(false);
    } finally {
      await handle.close().catch(() => {});
    }
  });
});
