/** 同一窗口内共享公开的只读资源。URI 只用于查找已登记的提供者，不会被当作文件或网络地址打开。 */
export type UiResourceProvider<P> = (id: string, signal: AbortSignal) => P | Promise<P>;

export type UiResourceSnapshot<P> =
  | { readonly status: 'unavailable'; readonly value: undefined }
  | { readonly status: 'loading'; readonly value: P | undefined }
  | { readonly status: 'ready'; readonly value: P }
  | { readonly status: 'error'; readonly value: P | undefined; readonly error: unknown };

export interface UiResourcesHandle {
  provide<P>(protocol: string, provider: UiResourceProvider<P>): () => void;
  /** 重读仍在订阅或固定中的 URI。 */
  refresh(uri: string): void;
  /** 标签页的 signal 中止、插件卸载、窗口关闭或调用返回的撤销函数时释放。 */
  pin(uri: string, signal: AbortSignal): () => void;
}

interface ResourceEntry {
  protocol: string;
  id: string;
  listeners: Set<() => void>;
  snapshot: UiResourceSnapshot<unknown>;
  request?: AbortController;
}

const UNAVAILABLE = Object.freeze({ status: 'unavailable', value: undefined } as const);
const LOADING = Object.freeze({ status: 'loading', value: undefined } as const);
const PROTOCOL = /^[a-z][a-z0-9_.-]*$/;

function parseUri(uri: string) {
  const match = typeof uri === 'string' && /^ds-resource:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!match || !PROTOCOL.test(match[1])) throw new TypeError('Expected ds-resource://<protocol>/<id>');
  // 只接受一个按 encodeURIComponent 编码的段。同一 id 只对应一个缓存键。
  const id = decodeURIComponent(match[2]);
  if (!id.trim() || id === '.' || id === '..' || /[/\\\p{Cc}]/u.test(id) || encodeURIComponent(id) !== match[2]) {
    throw new TypeError('Invalid resource id');
  }
  return { protocol: match[1], id };
}

export class UiResourceService {
  private readonly providers = new Map<string, UiResourceProvider<unknown>>();
  private readonly entries = new Map<string, ResourceEntry>();

  constructor(readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => {
      this.providers.clear();
      for (const entry of this.entries.values()) {
        entry.request?.abort();
        this.publish(entry, UNAVAILABLE);
      }
      this.entries.clear();
    }, { once: true });
  }

  provide(protocol: string, provider: UiResourceProvider<unknown>): () => void {
    if (this.signal.aborted) throw new Error('Resource service closed');
    if (typeof protocol !== 'string' || !PROTOCOL.test(protocol) || typeof provider !== 'function') throw new TypeError('Invalid resource provider');
    if (this.providers.has(protocol)) throw new Error(`Resource protocol "${protocol}" already registered`);
    this.providers.set(protocol, provider);
    this.reloadProtocol(protocol);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.providers.delete(protocol);
      this.reloadProtocol(protocol);
    };
  }

  snapshot<P>(uri: string): UiResourceSnapshot<P> {
    if (this.signal.aborted) return UNAVAILABLE;
    return (this.entries.get(uri)?.snapshot ?? LOADING) as UiResourceSnapshot<P>;
  }

  subscribe(uri: string, listener: () => void): () => void {
    if (this.signal.aborted) return () => {};
    let entry = this.entries.get(uri);
    if (!entry) {
      entry = { ...parseUri(uri), listeners: new Set(), snapshot: LOADING };
      this.entries.set(uri, entry);
      this.reload(entry);
    }
    const current = entry;
    const notify = () => listener();
    current.listeners.add(notify);
    return () => {
      if (!current.listeners.delete(notify) || current.listeners.size) return;
      this.entries.delete(uri);
      current.request?.abort();
    };
  }

  refresh(uri: string): void {
    const entry = this.entries.get(uri);
    if (entry) this.reload(entry);
  }

  private reloadProtocol(protocol: string): void {
    for (const entry of this.entries.values()) {
      if (entry.protocol === protocol) this.reload(entry);
    }
  }

  private reload(entry: ResourceEntry): void {
    const provider = this.providers.get(entry.protocol);
    const previous = entry.request;
    // 撤销提供者时清掉旧值，禁止跨插件实例继承数据。
    if (!provider) {
      entry.request = undefined;
      this.publish(entry, UNAVAILABLE);
      previous?.abort();
      return;
    }
    const request = new AbortController();
    entry.request = request;
    previous?.abort();
    if (request.signal.aborted) return;
    this.publish(entry, { status: 'loading', value: entry.snapshot.value });
    // 同一轮中撤销的订阅无需调用提供者；忽略不响应取消的旧请求。
    queueMicrotask(async () => {
      if (request.signal.aborted) return;
      let result: UiResourceSnapshot<unknown>;
      try {
        result = { status: 'ready', value: await provider(entry.id, request.signal) };
      } catch (error) {
        result = { status: 'error', value: entry.snapshot.value, error };
      }
      if (!request.signal.aborted) this.publish(entry, result);
    });
  }

  private publish(entry: ResourceEntry, snapshot: UiResourceSnapshot<unknown>): void {
    entry.snapshot = Object.freeze(snapshot);
    for (const listener of [...entry.listeners]) {
      try {
        listener();
      } catch (error) {
        console.error('[ui-kernel] resource subscriber failed', error);
      }
    }
  }
}
