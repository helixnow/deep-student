/**
 * browserChatHandoff — 内置浏览器 -> 对话输入栏零 setTimeout 持久化握手队列
 *
 * 设计契约（对齐 pendingChatNavigation）：
 * 1. 当聊天输入栏（useBrowserInputBridge）已挂载时，同步即时消费并返回回执；
 * 2. 当聊天窗口尚未打开或处于 React.lazy 冷启动挂载期间，将交接载荷写入内存队列与
 *    sessionStorage（带 60s TTL 与幂等 handoffId 去重），待 useBrowserInputBridge 挂载后
 *    立即拉取消费并清理，彻底消除盲猜挂载耗时的 setTimeout 重试循环；
 * 3. 本模块位于 foundation 层（src/shared），保持零上层依赖。
 */

export const BROWSER_CHAT_HANDOFF_STORAGE_KEY = 'dstu.browserChatHandoff.v1';
export const BROWSER_CHAT_HANDOFF_TTL_MS = 60_000;
const MAX_QUEUE_SIZE = 8;

export type BrowserChatContextMenuAction = 'explain' | 'translate' | 'ask_ai';

export interface BrowserChatHandoffRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface BrowserChatHandoffBase {
  handoffId: string;
  createdAt: number;
  browserSessionId?: string | null;
  chatSessionId?: string | null;
  pageUrl: string;
  pageTitle: string;
  semanticMarkdown?: string;
  rawTexList?: string[];
  codeBlocks?: string[];
  nodeSummary?: string | null;
}

export interface BrowserPointPromptHandoffItem extends BrowserChatHandoffBase {
  kind: 'point_prompt';
  selectionKind: 'region' | 'point';
  rect: BrowserChatHandoffRect;
  imageDataUrl: string;
  viewportWidth: number;
  viewportHeight: number;
  capturedAt: string;
  onConsumed?: () => void;
}

export interface BrowserContextMenuHandoffItem extends BrowserChatHandoffBase {
  kind: 'context_menu';
  action: BrowserChatContextMenuAction;
  selectionText: string;
  selectionMarkdown?: string;
  onConsumed?: () => void;
}

export type BrowserChatHandoffItem =
  | BrowserPointPromptHandoffItem
  | BrowserContextMenuHandoffItem;

export type BrowserChatHandoffInput =
  | (Omit<BrowserPointPromptHandoffItem, 'handoffId' | 'createdAt'> & {
      handoffId?: string;
      createdAt?: number;
    })
  | (Omit<BrowserContextMenuHandoffItem, 'handoffId' | 'createdAt'> & {
      handoffId?: string;
      createdAt?: number;
    });

export type BrowserChatHandoffConsumer = (item: BrowserChatHandoffItem) => boolean;

let handoffSeq = 0;
let memoryQueue: BrowserChatHandoffItem[] = [];
const consumedIds = new Set<string>();
const consumers = new Set<BrowserChatHandoffConsumer>();

export function createBrowserChatHandoffId(): string {
  handoffSeq += 1;
  return `bch_${Date.now()}_${handoffSeq}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

function parseNullableString(value: unknown): string | null | undefined {
  if (typeof value === 'string') return value;
  if (value === null) return null;
  return undefined;
}

function parseStoredHandoffItem(raw: unknown): BrowserChatHandoffItem | null {
  if (!isPlainRecord(raw)) return null;
  const handoffId = typeof raw.handoffId === 'string' ? raw.handoffId.trim() : '';
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Number.NaN;
  if (!handoffId || !Number.isFinite(createdAt)) return null;

  const pageUrl = typeof raw.pageUrl === 'string' ? raw.pageUrl : '';
  const pageTitle = typeof raw.pageTitle === 'string' ? raw.pageTitle : '';
  const browserSessionId = parseNullableString(raw.browserSessionId);
  const chatSessionId = parseNullableString(raw.chatSessionId);
  const semanticMarkdown =
    typeof raw.semanticMarkdown === 'string' ? raw.semanticMarkdown : undefined;
  const rawTexList = sanitizeStringArray(raw.rawTexList);
  const codeBlocks = sanitizeStringArray(raw.codeBlocks);
  const nodeSummary = parseNullableString(raw.nodeSummary);
  const base: BrowserChatHandoffBase = {
    handoffId,
    createdAt,
    pageUrl,
    pageTitle,
    ...(browserSessionId !== undefined ? { browserSessionId } : {}),
    ...(chatSessionId !== undefined ? { chatSessionId } : {}),
    ...(semanticMarkdown !== undefined ? { semanticMarkdown } : {}),
    ...(rawTexList ? { rawTexList } : {}),
    ...(codeBlocks ? { codeBlocks } : {}),
    ...(nodeSummary !== undefined ? { nodeSummary } : {}),
  };

  if (raw.kind === 'point_prompt') {
    const imageDataUrl = typeof raw.imageDataUrl === 'string' ? raw.imageDataUrl : '';
    if (!imageDataUrl) return null;
    const rawRect = isPlainRecord(raw.rect) ? raw.rect : {};
    const rect: BrowserChatHandoffRect = {
      x: typeof rawRect.x === 'number' && Number.isFinite(rawRect.x) ? rawRect.x : 0,
      y: typeof rawRect.y === 'number' && Number.isFinite(rawRect.y) ? rawRect.y : 0,
      width: typeof rawRect.width === 'number' && Number.isFinite(rawRect.width) ? rawRect.width : 0,
      height: typeof rawRect.height === 'number' && Number.isFinite(rawRect.height) ? rawRect.height : 0,
    };
    return {
      ...base,
      kind: 'point_prompt',
      selectionKind: raw.selectionKind === 'point' ? 'point' : 'region',
      rect,
      imageDataUrl,
      viewportWidth:
        typeof raw.viewportWidth === 'number' && Number.isFinite(raw.viewportWidth)
          ? raw.viewportWidth
          : 1,
      viewportHeight:
        typeof raw.viewportHeight === 'number' && Number.isFinite(raw.viewportHeight)
          ? raw.viewportHeight
          : 1,
      capturedAt: typeof raw.capturedAt === 'string' ? raw.capturedAt : new Date(createdAt).toISOString(),
    };
  }

  if (raw.kind === 'context_menu') {
    const action: BrowserChatContextMenuAction =
      raw.action === 'explain' || raw.action === 'translate' ? raw.action : 'ask_ai';
    const selectionText = typeof raw.selectionText === 'string' ? raw.selectionText : '';
    const selectionMarkdown =
      typeof raw.selectionMarkdown === 'string' ? raw.selectionMarkdown : undefined;
    if (!selectionText && !selectionMarkdown && !base.semanticMarkdown && !pageUrl) {
      return null;
    }
    return {
      ...base,
      kind: 'context_menu',
      action,
      selectionText,
      ...(selectionMarkdown ? { selectionMarkdown } : {}),
    };
  }

  return null;
}

function serializeQueueItem(item: BrowserChatHandoffItem): Record<string, unknown> {
  const { onConsumed: _omitCallback, ...serializable } = item;
  void _omitCallback;
  return serializable;
}

function readPersistedQueue(now: number): BrowserChatHandoffItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage?.getItem(BROWSER_CHAT_HANDOFF_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: BrowserChatHandoffItem[] = [];
    for (const entry of parsed) {
      const item = parseStoredHandoffItem(entry);
      if (!item) continue;
      if (consumedIds.has(item.handoffId)) continue;
      if (now - item.createdAt > BROWSER_CHAT_HANDOFF_TTL_MS) continue;
      valid.push(item);
    }
    return valid;
  } catch {
    return [];
  }
}

function writePersistedQueue(items: readonly BrowserChatHandoffItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    if (items.length === 0) {
      window.sessionStorage?.removeItem(BROWSER_CHAT_HANDOFF_STORAGE_KEY);
      return;
    }
    const payload = JSON.stringify(items.map(serializeQueueItem));
    window.sessionStorage?.setItem(BROWSER_CHAT_HANDOFF_STORAGE_KEY, payload);
  } catch {
    // 裁切大图超出 sessionStorage 配额时退回进程内队列，不阻断当前生命周期交接。
  }
}

function syncQueueSnapshot(now = Date.now()): BrowserChatHandoffItem[] {
  const byId = new Map<string, BrowserChatHandoffItem>();
  for (const persisted of readPersistedQueue(now)) {
    byId.set(persisted.handoffId, persisted);
  }
  for (const inMem of memoryQueue) {
    if (consumedIds.has(inMem.handoffId)) continue;
    if (now - inMem.createdAt > BROWSER_CHAT_HANDOFF_TTL_MS) continue;
    // 内存项保留 onConsumed 回调与大尺寸截图，优先级高于反序列化副本
    byId.set(inMem.handoffId, inMem);
  }
  const merged = [...byId.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-MAX_QUEUE_SIZE);
  memoryQueue = merged;
  writePersistedQueue(merged);
  return merged;
}

function normalizeInputItem(input: BrowserChatHandoffInput): BrowserChatHandoffItem {
  const handoffId = input.handoffId?.trim() || createBrowserChatHandoffId();
  const createdAt =
    typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
      ? input.createdAt
      : Date.now();
  return {
    ...input,
    handoffId,
    createdAt,
  } as BrowserChatHandoffItem;
}

export function isBrowserChatHandoffConsumed(handoffId: string | null | undefined): boolean {
  if (!handoffId) return false;
  return consumedIds.has(handoffId);
}

export function markBrowserChatHandoffConsumed(handoffId: string | null | undefined): void {
  const normalized = typeof handoffId === 'string' ? handoffId.trim() : '';
  if (!normalized) return;
  consumedIds.add(normalized);
  if (memoryQueue.some((item) => item.handoffId === normalized)) {
    memoryQueue = memoryQueue.filter((item) => item.handoffId !== normalized);
  }
  writePersistedQueue(memoryQueue);
}

/**
 * 尝试向当前已挂载的消费者即时同步投递；返回是否已被任一消费者接收。
 * 未被接收时不会入队，方便调用方先完成旧事件监听兼容再决定入队。
 */
export function tryDeliverBrowserChatHandoffNow(
  input: BrowserChatHandoffInput,
): { consumed: boolean; item: BrowserChatHandoffItem } {
  const item = normalizeInputItem(input);
  if (consumedIds.has(item.handoffId)) {
    return { consumed: true, item };
  }
  for (const consumer of [...consumers]) {
    try {
      if (consumer(item)) {
        markBrowserChatHandoffConsumed(item.handoffId);
        item.onConsumed?.();
        return { consumed: true, item };
      }
    } catch {
      // 单个消费者异常不得阻断其他窗口消费者尝试接收
    }
  }
  return { consumed: false, item };
}

/**
 * 将尚未被即时消费的交接载荷写入持久化待消费队列；
 * 若入队瞬间已有消费者挂载，则立即触发排空。
 */
export function enqueueBrowserChatHandoff(
  input: BrowserChatHandoffInput,
): BrowserChatHandoffItem {
  const item = normalizeInputItem(input);
  if (consumedIds.has(item.handoffId)) {
    return item;
  }
  const immediate = tryDeliverBrowserChatHandoffNow(item);
  if (immediate.consumed) {
    return immediate.item;
  }
  const current = syncQueueSnapshot();
  const deduped = current.filter((existing) => existing.handoffId !== item.handoffId);
  deduped.push(item);
  memoryQueue = deduped.slice(-MAX_QUEUE_SIZE);
  writePersistedQueue(memoryQueue);
  return item;
}

export function drainPendingBrowserChatHandoffs(consumer: BrowserChatHandoffConsumer): number {
  const snapshot = syncQueueSnapshot();
  if (snapshot.length === 0) return 0;
  let drained = 0;
  const remaining: BrowserChatHandoffItem[] = [];
  for (const item of snapshot) {
    if (consumedIds.has(item.handoffId)) continue;
    let accepted = false;
    try {
      accepted = consumer(item);
    } catch {
      accepted = false;
    }
    if (accepted) {
      consumedIds.add(item.handoffId);
      drained += 1;
      item.onConsumed?.();
    } else {
      remaining.push(item);
    }
  }
  memoryQueue = remaining;
  writePersistedQueue(remaining);
  return drained;
}

export function registerBrowserChatHandoffConsumer(
  consumer: BrowserChatHandoffConsumer,
): () => void {
  consumers.add(consumer);
  drainPendingBrowserChatHandoffs(consumer);
  return () => {
    consumers.delete(consumer);
  };
}

export function peekPendingBrowserChatHandoffs(): readonly BrowserChatHandoffItem[] {
  return syncQueueSnapshot();
}

export function __resetBrowserChatHandoffForTests(): void {
  memoryQueue = [];
  consumedIds.clear();
  consumers.clear();
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage?.removeItem(BROWSER_CHAT_HANDOFF_STORAGE_KEY);
    } catch {
      // noop
    }
  }
}
