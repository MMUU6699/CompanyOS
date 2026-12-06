/**
 * Minimal, dependency-free Engine.IO v4 / Socket.IO v4 WebSocket-only client
 * for Bun. Supports:
 * - Custom upgrade headers (`x-api-key`, `Origin`) required by HUMAIN Voice
 * - Engine.IO v4 OPEN (`0`), PING (`2`) -> PONG (`3`), CLOSE (`1`)
 * - Socket.IO v4 CONNECT (`40`), JSON EVENT (`42`), BINARY EVENT (`45<n>-`)
 * - Outbound and inbound binary attachments (raw WebSocket binary frames, EIO4)
 */

export interface SocketIoWsOptions {
  url: string;
  path?: string;
  headers?: Record<string, string>;
  connectTimeoutMs?: number;
}

type EventListener = (...args: unknown[]) => void;

interface PendingBinaryPacket {
  attachments: number;
  event: string;
  args: unknown[];
  received: Uint8Array[];
}

function buildSocketIoWsUrl(baseUrl: string, path: string): string {
  const parsed = new URL(baseUrl);
  const protocol = parsed.protocol === 'http:' || parsed.protocol === 'ws:' ? 'ws:' : 'wss:';
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const trimmedPath = cleanPath.endsWith('/') ? cleanPath : `${cleanPath}/`;
  return `${protocol}//${parsed.host}${trimmedPath}?EIO=4&transport=websocket`;
}

function hydratePlaceholders(value: unknown, buffers: Uint8Array[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => hydratePlaceholders(item, buffers));
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (rec._placeholder === true && typeof rec.num === 'number') {
      return buffers[rec.num] ?? new Uint8Array(0);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = hydratePlaceholders(v, buffers);
    }
    return out;
  }
  return value;
}

export class SocketIoWsClient {
  private ws: WebSocket | null = null;
  private listeners = new Map<string, Set<EventListener>>();
  private pendingBinary: PendingBinaryPacket | null = null;
  private connected = false;
  private closed = false;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: SocketIoWsOptions) {}

  get isConnected(): boolean {
    return this.connected && !this.closed && this.ws?.readyState === WebSocket.OPEN;
  }

  on(event: string, listener: EventListener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  once(event: string, listener: EventListener): () => void {
    const off = this.on(event, (...args) => {
      off();
      listener(...args);
    });
    return off;
  }

  private dispatch(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(...args);
      } catch {
        // Isolate listener failures so protocol heartbeats never break.
      }
    }
  }

  connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.closed) return Promise.reject(new Error('Socket already closed'));

    const wsUrl = buildSocketIoWsUrl(this.options.url, this.options.path ?? '/socket.io');
    const timeoutMs = this.options.connectTimeoutMs ?? 15_000;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        this.clearConnectTimer();
        this.close();
        reject(err);
      };

      this.connectTimer = setTimeout(() => {
        fail(new Error('Timed out connecting to HUMAIN Voice socket'));
      }, timeoutMs);

      let ws: WebSocket;
      try {
        // Bun's WebSocket supports a `{ headers }` init bag for non-browser auth headers.
        const WsCtor = WebSocket as unknown as new (
          url: string,
          init?: { headers?: Record<string, string> },
        ) => WebSocket;
        ws = new WsCtor(wsUrl, this.options.headers ? { headers: this.options.headers } : undefined);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onmessage = (event: MessageEvent) => {
        if (typeof event.data === 'string') {
          this.handleTextFrame(event.data, () => {
            if (!settled) {
              settled = true;
              this.clearConnectTimer();
              this.connected = true;
              resolve();
              this.dispatch('connect');
            }
          }, (reason) => {
            fail(new Error(reason));
          });
          return;
        }
        if (event.data instanceof ArrayBuffer) {
          this.handleBinaryFrame(new Uint8Array(event.data));
        } else if (ArrayBuffer.isView(event.data)) {
          this.handleBinaryFrame(
            new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength),
          );
        }
      };

      ws.onerror = () => {
        if (!settled) {
          fail(new Error('WebSocket handshake failed for HUMAIN Voice'));
        } else {
          this.dispatch('transport_error', new Error('HUMAIN Voice WebSocket error'));
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        const wasConnected = this.connected;
        this.connected = false;
        this.closed = true;
        this.clearConnectTimer();
        if (!settled) {
          settled = true;
          reject(new Error(`HUMAIN Voice socket closed before ready (code ${ev.code})`));
        } else if (wasConnected) {
          this.dispatch('disconnect', ev.code, ev.reason);
        }
      };
    });
  }

  emitJson(event: string, payload?: unknown): void {
    if (!this.isConnected || !this.ws) {
      throw new Error('HUMAIN Voice socket is not connected');
    }
    const args = payload === undefined ? [event] : [event, payload];
    this.ws.send(`42${JSON.stringify(args)}`);
  }

  emitBinary(event: string, data: Uint8Array): void {
    if (!this.isConnected || !this.ws) {
      throw new Error('HUMAIN Voice socket is not connected');
    }
    // Engine.IO 4 (`4`) + Socket.IO BINARY_EVENT (`5`) + 1 attachment (`1-`)
    this.ws.send(`451-${JSON.stringify([event, { _placeholder: true, num: 0 }])}`);
    const payload = new Uint8Array(data.byteLength);
    payload.set(data);
    this.ws.send(payload);
  }

  close(): void {
    if (this.closed && !this.ws) return;
    this.closed = true;
    this.connected = false;
    this.pendingBinary = null;
    this.clearConnectTimer();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send('41');
        }
        ws.close(1000, 'client closed');
      } catch {
        // Ignore close races.
      }
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private handleTextFrame(
    raw: string,
    onConnected: () => void,
    onConnectError: (reason: string) => void,
  ): void {
    if (!raw) return;
    const eioType = raw[0];
    if (eioType === '0') {
      // Engine.IO OPEN -> initiate Socket.IO CONNECT to default namespace `/`.
      try {
        this.ws?.send('40');
      } catch {
        onConnectError('Failed to send Socket.IO connect packet');
      }
      return;
    }
    if (eioType === '2') {
      // Engine.IO PING -> PONG immediately.
      try {
        this.ws?.send(`3${raw.slice(1)}`);
      } catch {
        // Ignore pong send failure on closing socket.
      }
      return;
    }
    if (eioType === '1') {
      // Engine.IO CLOSE
      this.close();
      return;
    }
    if (eioType !== '4') return;

    const sioType = raw[1];
    const body = raw.slice(2);
    if (sioType === '0') {
      onConnected();
      return;
    }
    if (sioType === '1') {
      this.dispatch('disconnect', 1000, 'server disconnected');
      this.close();
      return;
    }
    if (sioType === '4') {
      // Socket.IO CONNECT_ERROR
      let reason = 'HUMAIN Voice connection rejected';
      try {
        const parsed = JSON.parse(body) as { message?: string };
        if (parsed?.message) reason = parsed.message;
      } catch {
        if (body) reason = body;
      }
      onConnectError(reason);
      return;
    }
    if (sioType === '2') {
      // JSON EVENT: `42["event", ...args]` (ignoring optional ack id digits before `[`)
      const arrStart = body.indexOf('[');
      if (arrStart === -1) return;
      try {
        const parsed = JSON.parse(body.slice(arrStart)) as unknown[];
        if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') return;
        this.dispatch(parsed[0], ...parsed.slice(1));
      } catch {
        // Ignore malformed JSON event.
      }
      return;
    }
    if (sioType === '5') {
      // BINARY_EVENT: `45<attachments>-["event", ...]`
      const dash = body.indexOf('-');
      if (dash === -1) return;
      const attachments = Number.parseInt(body.slice(0, dash), 10);
      const rest = body.slice(dash + 1);
      const arrStart = rest.indexOf('[');
      if (!Number.isFinite(attachments) || attachments <= 0 || arrStart === -1) return;
      try {
        const parsed = JSON.parse(rest.slice(arrStart)) as unknown[];
        if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') return;
        this.pendingBinary = {
          attachments,
          event: parsed[0],
          args: parsed.slice(1),
          received: [],
        };
      } catch {
        this.pendingBinary = null;
      }
    }
  }

  private handleBinaryFrame(bytes: Uint8Array): void {
    const pending = this.pendingBinary;
    if (!pending) return;
    pending.received.push(bytes);
    if (pending.received.length < pending.attachments) return;
    this.pendingBinary = null;
    const hydrated = pending.args.map((arg) => hydratePlaceholders(arg, pending.received));
    this.dispatch(pending.event, ...hydrated);
  }
}
