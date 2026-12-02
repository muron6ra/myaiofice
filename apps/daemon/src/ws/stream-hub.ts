import { WsClientCommandSchema, type WsServerEvent } from '@myaioffice/shared';
import type { StreamHubInterface, WebSocketLike } from '../types.js';

const WS_READY_STATE_OPEN = 1;
const WS_READY_STATE_CLOSING = 2;

function decodeWsPayload(raw: unknown): string | null {
  if (typeof raw === 'string') {
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    return raw.toString('utf8');
  }
  if (Array.isArray(raw) && raw.every((chunk) => Buffer.isBuffer(chunk))) {
    return Buffer.concat(raw).toString('utf8');
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw).toString('utf8');
  }
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  }
  return null;
}

function sendJson(socket: WebSocketLike, payload: unknown): boolean {
  if (socket.readyState !== WS_READY_STATE_OPEN) {
    return false;
  }
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/**
 * Manages live WebSocket client subscriptions and project-scoped `WsServerEvent`
 * broadcasting with automatic dead-socket cleanup.
 */
export class StreamHub implements StreamHubInterface {
  private readonly clients = new Map<WebSocketLike, Set<string>>();

  registerSocket(socket: WebSocketLike): void {
    if (socket.readyState >= WS_READY_STATE_CLOSING || this.clients.has(socket)) {
      return;
    }

    const subscribedProjects = new Set<string>();
    this.clients.set(socket, subscribedProjects);

    socket.on('message', (raw: unknown) => {
      this.handleIncomingMessage(socket, subscribedProjects, raw);
    });

    const cleanup = () => {
      this.clients.delete(socket);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  broadcast(event: WsServerEvent): void {
    let serialized: string | null = null;

    for (const [socket, subscribedProjects] of [...this.clients.entries()]) {
      if (socket.readyState >= WS_READY_STATE_CLOSING) {
        this.clients.delete(socket);
        continue;
      }
      if (socket.readyState !== WS_READY_STATE_OPEN) {
        continue;
      }
      if (
        event.projectId !== 'global' &&
        subscribedProjects.size > 0 &&
        !subscribedProjects.has(event.projectId)
      ) {
        continue;
      }

      // Serialize once across all matching open clients.
      serialized ??= JSON.stringify(event);
      try {
        socket.send(serialized);
      } catch {
        this.clients.delete(socket);
      }
    }
  }

  getClientCount(): number {
    for (const socket of [...this.clients.keys()]) {
      if (socket.readyState >= WS_READY_STATE_CLOSING) {
        this.clients.delete(socket);
      }
    }
    return this.clients.size;
  }

  closeAll(): void {
    for (const socket of [...this.clients.keys()]) {
      try {
        socket.close(1000, 'Server shutting down');
      } catch {
        // Ignore sockets that are already closing or closed.
      }
    }
    this.clients.clear();
  }

  private handleIncomingMessage(
    socket: WebSocketLike,
    subscribedProjects: Set<string>,
    raw: unknown,
  ): void {
    const text = decodeWsPayload(raw);
    if (text === null) {
      sendJson(socket, { type: 'error', error: 'Invalid WebSocket command' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      sendJson(socket, { type: 'error', error: 'Invalid WebSocket command' });
      return;
    }

    const command = WsClientCommandSchema.safeParse(parsed);
    if (!command.success) {
      sendJson(socket, { type: 'error', error: 'Invalid WebSocket command' });
      return;
    }

    switch (command.data.type) {
      case 'subscribe_project':
        subscribedProjects.add(command.data.projectId);
        break;
      case 'unsubscribe_project':
        subscribedProjects.delete(command.data.projectId);
        break;
      case 'ping':
        if (!sendJson(socket, { type: 'pong', timestamp: command.data.timestamp ?? Date.now() })) {
          this.clients.delete(socket);
        }
        break;
    }
  }
}
