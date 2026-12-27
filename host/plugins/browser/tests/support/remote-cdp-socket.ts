import type { RemoteCdpWebSocketLike } from '../../src/remote-cdp-surface.ts';

export type CdpHandler = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

export class InMemoryCdpSocket implements RemoteCdpWebSocketLike {
  readyState = 0;
  readonly sent: Array<{ id: number; method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private readonly handler: CdpHandler;
  closed = false;

  constructor(handler: CdpHandler, autoOpen = true) {
    this.handler = handler;
    if (autoOpen) {
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = 1;
        this.emit('open', {});
      });
    }
  }

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(listener);
    if (idx >= 0) list.splice(idx, 1);
  }

  get listenerCount(): number {
    return [...this.listeners.values()].reduce((count, list) => count + list.length, 0);
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  pushServerEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    const payload = JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) });
    this.emit('message', { data: payload });
  }

  send(raw: string): void {
    const msg = JSON.parse(raw) as {
      id: number; method: string; params?: Record<string, unknown>; sessionId?: string;
    };
    this.sent.push(msg);
    queueMicrotask(async () => {
      if (this.closed) return;
      try {
        const result = await this.handler(msg.method, msg.params ?? {}, msg.sessionId);
        this.emit('message', { data: JSON.stringify({ id: msg.id, result }) });
      } catch (error) {
        this.emit('message', {
          data: JSON.stringify({
            id: msg.id,
            error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
          }),
        });
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }
}
