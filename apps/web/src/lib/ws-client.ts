import {
  WsServerEventSchema,
  type WsClientCommand,
  type WsServerEvent,
} from '@myaioffice/shared';

const WS_CONNECTING = 0;
const WS_OPEN = 1;

/** Minimal WebSocket contract supporting native browser WebSockets and test mocks. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** Injectable WebSocket constructor signature for browser and unit-test usage. */
export type WebSocketConstructor = new (url: string) => WebSocketLike;

/** Configuration options for OfficeWsClient. */
export interface OfficeWsClientOptions {
  url?: string;
  WebSocketImpl?: WebSocketConstructor;
  onEvent?: (event: WsServerEvent) => void;
  onConnectionChange?: (connected: boolean) => void;
  onPong?: (timestamp?: number) => void;
  onError?: (error: unknown) => void;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  pingIntervalMs?: number;
}

function resolveDefaultWsUrl(): string {
  const configured = process.env.NEXT_PUBLIC_DAEMON_WS_URL?.trim();
  return configured && configured.length > 0 ? configured : 'ws://127.0.0.1:4310/ws';
}

/** Resilient WebSocket client managing project subscriptions, heartbeats, and reconnect backoff. */
export class OfficeWsClient {
  readonly url: string;
  private readonly WebSocketImpl?: WebSocketConstructor;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly pingIntervalMs: number;

  private readonly eventListeners = new Set<(event: WsServerEvent) => void>();
  private readonly connectionListeners = new Set<(connected: boolean) => void>();
  private readonly onPong?: (timestamp?: number) => void;
  private readonly onError?: (error: unknown) => void;

  private socket: WebSocketLike | null = null;
  private subscribedProjectId: string | null = null;
  private connected = false;
  private manuallyClosed = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: OfficeWsClientOptions) {
    this.url = options?.url?.trim() || resolveDefaultWsUrl();
    this.WebSocketImpl = options?.WebSocketImpl;
    this.baseReconnectDelayMs = options?.baseReconnectDelayMs ?? 500;
    this.maxReconnectDelayMs = options?.maxReconnectDelayMs ?? 15_000;
    this.pingIntervalMs = options?.pingIntervalMs ?? 25_000;
    this.onPong = options?.onPong;
    this.onError = options?.onError;

    if (options?.onEvent) {
      this.eventListeners.add(options.onEvent);
    }
    if (options?.onConnectionChange) {
      this.connectionListeners.add(options.onConnectionChange);
    }
  }

  connect(): void {
    if (
      this.socket &&
      (this.socket.readyState === WS_CONNECTING || this.socket.readyState === WS_OPEN)
    ) {
      return;
    }

    const SocketCtor =
      this.WebSocketImpl ??
      (typeof globalThis.WebSocket === 'function'
        ? (globalThis.WebSocket as unknown as WebSocketConstructor)
        : undefined);
    if (!SocketCtor) {
      return;
    }

    this.clearReconnectTimer();
    this.manuallyClosed = false;

    const sock = new SocketCtor(this.url);
    this.socket = sock;

    sock.onopen = () => {
      this.reconnectAttempts = 0;
      this.setConnected(true);
      if (this.subscribedProjectId) {
        this.sendCommand({ type: 'subscribe_project', projectId: this.subscribedProjectId });
      }
      this.startPingLoop();
    };

    sock.onmessage = (msgEvent) => {
      this.handleMessage(msgEvent.data);
    };

    sock.onerror = (err) => {
      this.onError?.(err);
    };

    sock.onclose = () => {
      this.stopPingLoop();
      if (this.socket === sock) {
        this.socket = null;
      }
      this.setConnected(false);
      if (!this.manuallyClosed) {
        this.scheduleReconnect();
      }
    };
  }

  disconnect(): void {
    this.manuallyClosed = true;
    this.clearReconnectTimer();
    this.stopPingLoop();
    if (this.socket) {
      const current = this.socket;
      this.socket = null;
      current.onopen = null;
      current.onmessage = null;
      current.onclose = null;
      current.onerror = null;
      current.close(1000, 'Client disconnected');
    }
    this.setConnected(false);
  }

  subscribeProject(projectId: string | null): void {
    const previous = this.subscribedProjectId;
    if (previous === projectId) {
      return;
    }

    if (previous) {
      this.sendCommand({ type: 'unsubscribe_project', projectId: previous });
    }

    this.subscribedProjectId = projectId;
    if (projectId) {
      this.sendCommand({ type: 'subscribe_project', projectId });
    }
  }

  unsubscribeProject(projectId?: string): void {
    const target = projectId ?? this.subscribedProjectId;
    if (!target) {
      return;
    }
    if (this.subscribedProjectId === target) {
      this.subscribedProjectId = null;
    }
    this.sendCommand({ type: 'unsubscribe_project', projectId: target });
  }

  sendPing(): void {
    this.sendCommand({ type: 'ping', timestamp: Date.now() });
  }

  sendCommand(command: WsClientCommand): boolean {
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify(command));
    return true;
  }

  onEvent(listener: (event: WsServerEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onConnectionChange(listener: (connected: boolean) => void): () => void {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  isConnected(): boolean {
    return this.connected;
  }

  getSubscribedProjectId(): string | null {
    return this.subscribedProjectId;
  }

  private handleMessage(raw: unknown): void {
    const text = typeof raw === 'string' ? raw : String(raw ?? '');
    if (!text) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).type === 'pong') {
      const ts = (parsed as Record<string, unknown>).timestamp;
      this.onPong?.(typeof ts === 'number' ? ts : undefined);
      return;
    }

    const result = WsServerEventSchema.safeParse(parsed);
    if (!result.success) {
      return;
    }

    for (const listener of this.eventListeners) {
      listener(result.data);
    }
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) {
      return;
    }
    this.connected = next;
    for (const listener of this.connectionListeners) {
      listener(next);
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delay = Math.min(
      this.baseReconnectDelayMs * 2 ** this.reconnectAttempts,
      this.maxReconnectDelayMs,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed) {
        this.connect();
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    if (this.pingIntervalMs <= 0) {
      return;
    }
    this.pingTimer = setInterval(() => {
      this.sendPing();
    }, this.pingIntervalMs);
  }

  private stopPingLoop(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}

/** Shared WebSocket client singleton (call `.connect()` from client root). */
export const officeWs = new OfficeWsClient();
