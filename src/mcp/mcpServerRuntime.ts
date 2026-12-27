import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpServerConfig } from './mcpService';

type RateWindow = { timestamps: number[]; limit: number };

function reserveSlot({ timestamps, limit }: RateWindow) {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  const now = Date.now();
  while (timestamps.length && now - timestamps[0] >= 1000) timestamps.shift();
  if (timestamps.length >= limit) return timestamps[0] + 1000 - now;
  timestamps.push(now);
  return 0;
}

async function closeClient(client: Client) {
  client.onclose = undefined;
  client.onerror = undefined;
  try {
    await client.close();
  } catch {
    // A disconnected transport can already be closed.
  }
}

/** One instance per configured server. Only a completed handshake publishes a client. */
export class McpServerRuntime {
  readonly cfg: McpServerConfig;
  client?: Client;
  error?: string;
  lastEventId?: string;
  retryAttempts = 0;

  private readonly lifetime = new AbortController();
  private readonly open: (server: McpServerRuntime) => Promise<void>;
  private connecting?: Promise<void>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private keepalive?: ReturnType<typeof setInterval>;

  constructor(cfg: McpServerConfig, open: (server: McpServerRuntime) => Promise<void>) {
    this.cfg = cfg;
    this.open = open;
  }

  get active() { return !this.lifetime.signal.aborted; }

  /** Manual connections, retries, keepalive and tool dispatch all join the same handshake. */
  connect(): Promise<void> {
    if (!this.active || this.client) return Promise.resolve();
    clearTimeout(this.retryTimer);
    this.connecting ??= Promise.resolve()
      .then(() => this.active ? this.open(this) : undefined)
      .finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  async establish(client: Client, transport: Parameters<Client['connect']>[0]): Promise<boolean> {
    if (!this.active) return false;
    const cancel = () => { void closeClient(client); };
    this.lifetime.signal.addEventListener('abort', cancel, { once: true });
    try {
      await client.connect(transport);
      if (!this.active) {
        await closeClient(client);
        return false;
      }
      this.client = client;
      this.retryAttempts = 0;
      this.error = undefined;
      return true;
    } catch (error) {
      await closeClient(client);
      throw error;
    } finally {
      this.lifetime.signal.removeEventListener('abort', cancel);
    }
  }

  scheduleRetry() {
    if (!this.active || this.client || this.retryAttempts >= 5) return;
    const attempt = ++this.retryAttempts;
    const delay = attempt === 1 ? 500 : Math.min(60_000, 2_000 * 2 ** (attempt - 2));
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { void this.connect(); }, delay);
    return { attempt, delay };
  }

  monitor(client: Client, ping: () => Promise<void>, reconnect: () => Promise<void>) {
    if (this.client !== client) return;
    let failures = 0;
    this.keepalive = setInterval(async () => {
      try {
        await ping();
        failures = 0;
      } catch {
        if (++failures >= 3 && this.release(client)) await reconnect();
      }
    }, 90_000);
  }

  /** Late errors and ping results from a replaced client cannot disconnect its successor. */
  release(client: Client): boolean {
    if (this.client !== client) return false;
    this.client = undefined;
    clearInterval(this.keepalive);
    void closeClient(client);
    return true;
  }

  private wait(ms: number, connection?: Promise<void>) {
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.lifetime.signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.lifetime.signal.addEventListener('abort', finish, { once: true });
      connection?.then(finish, finish);
    });
  }

  /** Both the first attempt and a retry obtain their client here, after all waits. */
  async dispatch<T>(send: (client: Client) => Promise<T>, unavailable: () => T, rate?: RateWindow): Promise<T> {
    while (this.active) {
      if (!this.client) await this.wait(8_000, this.connect());
      if (!this.client) break;
      const delay = rate ? reserveSlot(rate) : 0;
      if (!delay) return send(this.client);
      await this.wait(delay);
    }
    return unavailable();
  }

  dispose() {
    this.lifetime.abort();
    clearTimeout(this.retryTimer);
    if (this.client) this.release(this.client);
  }
}
