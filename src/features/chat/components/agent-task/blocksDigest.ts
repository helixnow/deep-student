/**
 * 面板与产物订阅按 Map 身份共享一次扫描。流式正文更新会生成新 Map，
 * 未变的工具块仍是原对象，可复用浏览器摘要和仍在展示的工具序列。
 */

import type { Block } from '../../core/types/block';
import {
  asRecord,
  firstString,
  isRuntimeTool,
  isTodoTool,
  normalizeToolName,
  unwrapToolData,
} from './extractors';

export interface BrowserScreenshotDigest {
  kind: 'browser_screenshot';
  blockId: string;
  status: Block['status'];
  available: boolean;
  url?: string;
  width?: number;
  height?: number;
  annotated: boolean;
  locator?: string;
  artifactPath?: string;
  artifactHandle?: string;
}

export interface BrowserExtractContentDigest {
  kind: 'browser_extract_content';
  blockId: string;
  status: Block['status'];
  url?: string;
  title?: string;
  charCount?: number;
  truncated: boolean;
}

export interface BrowserTabsDigest {
  kind: 'browser_tabs';
  blockId: string;
  status: Block['status'];
  tabAction?: string;
  tabCount?: number;
}

export interface BrowserObserveDigest {
  kind: 'browser_observe';
  blockId: string;
  status: Block['status'];
  observeKind?: string;
  url?: string;
  consoleCount?: number;
  networkCount?: number;
}

export interface BrowserActionDigest {
  kind: 'browser_action';
  blockId: string;
  toolName: string;
  status: Block['status'];
  url?: string;
  intent?: string;
  stepCount?: number;
  startedAt?: number;
  endedAt?: number;
}

export type BrowserToolDigestEntry =
  | BrowserScreenshotDigest
  | BrowserExtractContentDigest
  | BrowserTabsDigest
  | BrowserObserveDigest
  | BrowserActionDigest;

export interface BlocksDigest {
  /** blocks Map 规模（O(1)） */
  size: number;
  /** 是否出现过 runtime/browser 工具块（面板「本地」区出现条件） */
  runtimeActivity: boolean;
  /** 已落终态（success/error）的工具块数（产物 registry 增量补齐触发器） */
  terminalToolCount: number;
  /** todo 工具块数组；与上一份 digest 逐元素身份相同则复用同一引用 */
  todoBlocks: Block[];
  /** 浏览器专项工具块摘要（screenshot / extract_content / tabs / observe） */
  browserActivity: BrowserToolDigestEntry[];
}

const EMPTY_TODO_BLOCKS: Block[] = [];
const EMPTY_BROWSER_ACTIVITY: BrowserToolDigestEntry[] = [];

const EMPTY_DIGEST: BlocksDigest = {
  size: 0,
  runtimeActivity: false,
  terminalToolCount: 0,
  todoBlocks: EMPTY_TODO_BLOCKS,
  browserActivity: EMPTY_BROWSER_ACTIVITY,
};

const browserSummaries = new WeakMap<Block, BrowserToolDigestEntry>();
const digestCache = new WeakMap<Map<string, Block>, BlocksDigest>();

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractObserveJsonBody(raw: string): string | null {
  const unwrapped = raw
    .trim()
    .replace(/^<untrusted_web_content\b[^>]*>\s*/i, '')
    .replace(/\s*<\/untrusted_web_content>$/i, '')
    .trim();
  if (!unwrapped) return null;
  if (unwrapped.startsWith('{') && unwrapped.endsWith('}')) {
    return unwrapped;
  }
  const openSep = unwrapped.search(/(?:^|\n)---\r?\n/);
  if (openSep >= 0) {
    const bodyStart = unwrapped.indexOf('\n', openSep + (unwrapped[openSep] === '\n' ? 1 : 0)) + 1;
    const closeMatch = /\r?\n---\s*$/.exec(unwrapped);
    if (closeMatch && closeMatch.index >= bodyStart) {
      const candidate = unwrapped.slice(bodyStart, closeMatch.index).trim();
      if (candidate.startsWith('{')) return candidate;
    }
  }
  const firstBrace = unwrapped.indexOf('{');
  const lastBrace = unwrapped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return unwrapped.slice(firstBrace, lastBrace + 1);
  }
  return null;
}

function parseObservePayloadCounts(observations: unknown): {
  consoleCount?: number;
  networkCount?: number;
} {
  if (typeof observations !== 'string' || !observations.trim()) return {};
  const jsonBody = extractObserveJsonBody(observations);
  if (!jsonBody) return {};
  try {
    const parsed = asRecord(JSON.parse(jsonBody));
    if (!parsed) return {};
    return {
      consoleCount: Array.isArray(parsed.console) ? parsed.console.length : undefined,
      networkCount: Array.isArray(parsed.network) ? parsed.network.length : undefined,
    };
  } catch {
    return {};
  }
}

export function summarizeBrowserToolBlock(block: Block): BrowserToolDigestEntry | null {
  const toolName = block?.toolName;
  if (typeof toolName !== 'string' || toolName.length === 0) return null;
  const short = normalizeToolName(toolName);
  if (!short.startsWith('browser_')) {
    return null;
  }

  const data = unwrapToolData(block.toolOutput);
  const input = asRecord(block.toolInput);

  if (
    short !== 'browser_screenshot'
    && short !== 'browser_extract_content'
    && short !== 'browser_tabs'
    && short !== 'browser_observe'
  ) {
    const actions = Array.isArray(input?.actions) ? input.actions : undefined;
    const stepCount = short === 'browser_batch'
      ? finiteNumber(data.executed_steps) ?? actions?.length ?? 1
      : 1;
    return {
      kind: 'browser_action',
      blockId: block.id,
      toolName: short,
      status: block.status,
      url: firstString(data.url, input?.url),
      intent: firstString(data.intent, input?.element, input?.title),
      stepCount,
      startedAt: finiteNumber(block.startedAt),
      endedAt: finiteNumber(block.endedAt),
    };
  }

  if (short === 'browser_screenshot') {
    const handle = asRecord(data.object_handle);
    const locator = firstString(data.locator, handle?.locator);
    const artifactPath = firstString(data.artifact_path, data.artifactPath);
    const artifactHandle = firstString(
      handle?.handle_id,
      handle?.handleId,
      handle?.id,
      locator,
      artifactPath,
    );
    return {
      kind: 'browser_screenshot',
      blockId: block.id,
      status: block.status,
      available: data.available !== false,
      url: firstString(data.url),
      width: finiteNumber(data.width),
      height: finiteNumber(data.height),
      annotated: data.annotated === true,
      locator,
      artifactPath,
      artifactHandle,
    };
  }

  if (short === 'browser_extract_content') {
    const totalChars = finiteNumber(data.total_chars) ?? finiteNumber(data.totalChars);
    const fallbackChars = typeof data.content === 'string' ? data.content.length : undefined;
    return {
      kind: 'browser_extract_content',
      blockId: block.id,
      status: block.status,
      url: firstString(data.url),
      title: firstString(data.title),
      charCount: totalChars ?? fallbackChars,
      truncated: data.truncated === true,
    };
  }

  if (short === 'browser_tabs') {
    const tabAction = firstString(data.tab_action, data.tabAction, input?.action);
    const nestedResult = asRecord(data.result);
    const tabCount = Array.isArray(data.tabs)
      ? data.tabs.length
      : Array.isArray(nestedResult?.tabs)
        ? nestedResult.tabs.length
        : finiteNumber(data.tab_count) ?? finiteNumber(data.tabCount);
    return {
      kind: 'browser_tabs',
      blockId: block.id,
      status: block.status,
      tabAction,
      tabCount,
    };
  }

  const observeKind = firstString(data.kind, input?.kind);
  const parsedFromObservations = parseObservePayloadCounts(data.observations);
  const consoleCount = Array.isArray(data.console)
    ? data.console.length
    : finiteNumber(data.console_count)
      ?? finiteNumber(data.consoleCount)
      ?? parsedFromObservations.consoleCount;
  const networkCount = Array.isArray(data.network)
    ? data.network.length
    : finiteNumber(data.network_count)
      ?? finiteNumber(data.networkCount)
      ?? parsedFromObservations.networkCount;
  return {
    kind: 'browser_observe',
    blockId: block.id,
    status: block.status,
    observeKind,
    url: firstString(data.url),
    consoleCount,
    networkCount,
  };
}

interface SequenceNode<T extends object> {
  prefix?: SequenceNode<T>;
  children: WeakMap<T, WeakRef<SequenceNode<T>>>;
  result?: WeakRef<T[]>;
}

/**
 * 按对象身份逐项查找，查询成本只取决于本次序列长度。
 * 展示中的数组通过 paths 保留从末项到根的路径。反向链接均为弱引用，
 * 以便回收旧前缀数组，以及重排后所有块仍存在的旧路径。
 */
function createSequenceCache<T extends object>(empty: T[]) {
  const root: SequenceNode<T> = { children: new WeakMap() };
  const paths = new WeakMap<T[], SequenceNode<T>>();
  return (items: T[]): T[] => {
    if (items.length === 0) return empty;
    let node = root;
    for (const item of items) {
      let child = node.children.get(item)?.deref();
      if (!child) {
        child = { prefix: node, children: new WeakMap() };
        node.children.set(item, new WeakRef(child));
      }
      node = child;
    }
    const previous = node.result?.deref();
    if (previous) return previous;
    paths.set(items, node);
    node.result = new WeakRef(items);
    return items;
  };
}

const internTodoBlocks = createSequenceCache(EMPTY_TODO_BLOCKS);
const internBrowserActivity = createSequenceCache(EMPTY_BROWSER_ACTIVITY);

function computeDigest(blocks: Map<string, Block>): BlocksDigest {
  let runtimeActivity = false;
  let terminalToolCount = 0;
  const todo: Block[] = [];
  const browserEntries: BrowserToolDigestEntry[] = [];

  for (const block of blocks.values()) {
    const toolName = block?.toolName;
    if (typeof toolName !== 'string' || toolName.length === 0) continue;
    const short = normalizeToolName(toolName);
    if (!runtimeActivity) {
      if (
        isRuntimeTool(toolName)
        || short === 'browser_downloads'
        || short === 'browser_file_upload'
        || short === 'browser_screenshot'
      ) {
        runtimeActivity = true;
      }
    }
    if (block.status === 'success' || block.status === 'error') terminalToolCount += 1;
    if (isTodoTool(block)) todo.push(block);
    if (!short.startsWith('browser_')) continue;
    let entry = browserSummaries.get(block);
    if (!entry) {
      const summary = summarizeBrowserToolBlock(block);
      if (!summary) continue;
      browserSummaries.set(block, summary);
      entry = summary;
    }
    browserEntries.push(entry);
  }

  const todoBlocks = internTodoBlocks(todo);
  const browserActivity = internBrowserActivity(browserEntries);

  return { size: blocks.size, runtimeActivity, terminalToolCount, todoBlocks, browserActivity };
}

/**
 * 取 blocks Map 的工具面摘要；同一 Map 实例（同一 flush）只计算一次，
 * 后续调用 O(1) 命中缓存。
 */
export function getBlocksDigest(blocks: Map<string, Block> | undefined | null): BlocksDigest {
  if (!blocks) return EMPTY_DIGEST;
  const cached = digestCache.get(blocks);
  if (cached) return cached;
  const digest = computeDigest(blocks);
  digestCache.set(blocks, digest);
  return digest;
}
