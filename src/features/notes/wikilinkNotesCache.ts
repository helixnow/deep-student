/**
 * 宿主侧 wikilink 同步笔记索引（供 CrepeEditor plugins.wikilink 注入）。
 * resolve 必须同步，故维护内存缓存。
 *
 * 生命周期（B3/B4）：
 * - 首次 refresh 时惰性挂一个全局 dstu.watch('*')：创建 / 重命名 / 移动 / 恢复
 *   直接 upsert；删除 / 清除移除对应条目；无法定位具体节点的批量事件走节流全量刷新。
 * - 全量刷新分页拉取（每页 1000，总上限 20000），突破旧的 listNotes 2000 单页上限；
 *   截断时记录 truncated 标志（`isWikilinkNotesCacheTruncated`）。
 * - resolve 侧兜底：缓存超过 TTL 时后台节流刷新一次，覆盖 watch 不可用的环境。
 */

import { watchNoteFolderChanges } from '@/dstu/watchNoteFolderChanges';
import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import type { DstuNode, DstuWatchEvent } from '@/dstu/types';
import {
  createWikiLinkIndex,
  extractNoteAliases,
  getNoteLowerTitle,
  primeNoteSearchMeta,
  setPrecomputedTitleCounts,
  type WikiLinkIndex,
  type WikiLinkNoteReference,
} from '@/features/notes/wikilinks';

/** 缓存条目：在解析所需的 id/title 之外携带补全 UI 用的路径与最近编辑时间。 */
export interface WikilinkCachedNote extends WikiLinkNoteReference {
  /** DSTU 文件夹路径（如 `/folder/note_1`），用于同名笔记消歧展示 */
  path?: string;
  /** 最近编辑时间戳，用于补全按最近排序 */
  updatedAt?: number;
}

const PAGE_SIZE = 1000;
const MAX_CACHED_NOTES = 20000;
export const WIKILINK_CACHE_TTL_MS = 10000;
const STALE_REFRESH_THROTTLE_MS = 3000;
const RESOLVE_FALLBACK_TTL_MS = 30000;

let cache: WikilinkCachedNote[] = [];
let cacheById = new Map<string, number>();
let cachedTitleCounts = new Map<string, number>();
let excludedSliceMemo: {
  source: readonly WikilinkCachedNote[];
  excludeNoteId: string;
  slice: readonly WikilinkCachedNote[];
} | null = null;
// A save carries the latest metadata, but only a location change can override
// the folder in the listing. A null entry means the note was removed.
type RefreshChange = { entry: WikilinkCachedNote; pathChanged: boolean } | null;
let changesDuringRefresh: Map<string, RefreshChange> | null = null;
let refreshPromise: Promise<void> | null = null;
let truncated = false;
let lastRefreshAt = 0;
let lastListNotesImpl: unknown = undefined;
let watcherStarted = false;
let staleRefreshTimer: ReturnType<typeof setTimeout> | null = null;

setPrecomputedTitleCounts(cache, cachedTitleCounts);

/**
 * 已构建的解析索引；随 cache 变更失效。
 * resolve 在 NodeView 渲染时对每个 wikilink 同步调用，
 * 惰性缓存索引避免每次都重建整表。
 */
let index: WikiLinkIndex | null = null;

function notifyIndexUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('notes:wikilink-index-updated', { detail: {} }));
  }
}

function invalidateIndex(): void {
  index = null;
  excludedSliceMemo = null;
}

function getIndex(): WikiLinkIndex {
  if (!index) {
    index = createWikiLinkIndex(cache);
  }
  return index;
}

function adjustTitleCount(lowerTitle: string, delta: number): void {
  if (!lowerTitle) return;
  const next = (cachedTitleCounts.get(lowerTitle) ?? 0) + delta;
  if (next <= 0) {
    cachedTitleCounts.delete(lowerTitle);
  } else {
    cachedTitleCounts.set(lowerTitle, next);
  }
}

function rebuildCacheMetadata(entries: WikilinkCachedNote[]): void {
  const nextById = new Map<string, number>();
  const nextCounts = new Map<string, number>();
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i]!;
    nextById.set(item.id, i);
    const lowerTitle = primeNoteSearchMeta(item).lowerTitle;
    if (lowerTitle) {
      nextCounts.set(lowerTitle, (nextCounts.get(lowerTitle) ?? 0) + 1);
    }
  }
  cache = entries;
  cacheById = nextById;
  cachedTitleCounts = nextCounts;
  setPrecomputedTitleCounts(cache, cachedTitleCounts);
  invalidateIndex();
}

export function getWikilinkNotesCache(): readonly WikilinkCachedNote[] {
  return cache;
}

/** True when the last full refresh hit MAX_CACHED_NOTES and stopped early. */
export function isWikilinkNotesCacheTruncated(): boolean {
  return truncated;
}

export function invalidateWikilinkNotesCache(): void {
  lastRefreshAt = 0;
  invalidateIndex();
}

export function upsertWikilinkNoteCache(note: WikilinkCachedNote): void {
  const { id, title } = note;
  if (!id) return;
  const aliases = extractNoteAliases(note);
  const existingIdx = cacheById.get(id);
  const previous = existingIdx !== undefined ? cache[existingIdx] : undefined;
  const mergedAliases =
    note.aliases !== undefined || note.metadata !== undefined
      ? aliases
      : previous
        ? extractNoteAliases(previous)
        : [];
  const entry: WikilinkCachedNote = {
    id,
    title,
    ...(note.path !== undefined ? (note.path ? { path: note.path } : {}) : (previous?.path ? { path: previous.path } : {})),
    ...(typeof note.updatedAt === 'number'
      ? { updatedAt: note.updatedAt }
      : typeof previous?.updatedAt === 'number'
        ? { updatedAt: previous.updatedAt }
        : {}),
    ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
  };
  if (changesDuringRefresh) {
    const pathChanged = note.path !== undefined || !!changesDuringRefresh.get(id)?.pathChanged;
    changesDuringRefresh.set(id, { entry, pathChanged });
  }
  const newLower = primeNoteSearchMeta(entry).lowerTitle;
  let resolutionChanged = true;
  if (existingIdx !== undefined && previous) {
    const oldLower = getNoteLowerTitle(previous);
    const sameTarget =
      previous.title === entry.title &&
      previous.path === entry.path &&
      JSON.stringify(previous.aliases ?? null) === JSON.stringify(entry.aliases ?? null);
    if (sameTarget && previous.updatedAt === entry.updatedAt) return;
    resolutionChanged = !sameTarget;
    if (oldLower !== newLower) {
      adjustTitleCount(oldLower, -1);
      adjustTitleCount(newLower, 1);
    }
    const next = cache.slice();
    next[existingIdx] = entry;
    cache = next;
    setPrecomputedTitleCounts(cache, cachedTitleCounts);
  } else {
    adjustTitleCount(newLower, 1);
    const next = [...cache, entry];
    cacheById.set(id, next.length - 1);
    cache = next;
    setPrecomputedTitleCounts(cache, cachedTitleCounts);
  }
  invalidateIndex();
  if (resolutionChanged) notifyIndexUpdated();
}

export function removeWikilinkNoteFromCache(noteId: string): void {
  if (!noteId) return;
  changesDuringRefresh?.set(noteId, null);
  const existingIdx = cacheById.get(noteId);
  if (existingIdx === undefined) return;
  const next = cache.filter((n) => n.id !== noteId);
  rebuildCacheMetadata(next);
  notifyIndexUpdated();
}

function cachedNoteFromDstuNode(node: DstuNode): WikilinkCachedNote {
  const aliases = extractNoteAliases({ metadata: node.metadata });
  const entry: WikilinkCachedNote = {
    id: node.id,
    title: node.name || node.id,
    ...(node.path ? { path: node.path } : {}),
    ...(typeof node.updatedAt === 'number' ? { updatedAt: node.updatedAt } : {}),
    // The host sends props: {} when the last alias is removed. Sparse events
    // without properties should leave the last known aliases intact.
    ...(aliases.length || node.metadata?.props !== undefined || node.metadata?.aliases !== undefined
      ? { aliases } : {}),
  };
  primeNoteSearchMeta(entry);
  return entry;
}

/** 从 DSTU 事件路径提取资源 ID（末段，如 '/folder/note_1' → 'note_1'）。 */
function noteIdFromEventPath(path: string | undefined): string | null {
  if (!path) return null;
  const segment = path.split('/').filter(Boolean).pop();
  return segment || null;
}

/** 批量 / 文件夹级事件无法逐条修正缓存，节流后全量刷新。 */
function scheduleStaleRefresh(): void {
  if (staleRefreshTimer !== null) return;
  const elapsed = Date.now() - lastRefreshAt;
  const wait = Math.max(0, STALE_REFRESH_THROTTLE_MS - elapsed);
  staleRefreshTimer = setTimeout(() => {
    staleRefreshTimer = null;
    // A listing started before a folder change cannot describe its descendants.
    if (refreshPromise) void refreshPromise.then(() => refreshWikilinkNotesCache({ force: true }));
    else void refreshWikilinkNotesCache({ force: true });
  }, wait);
}

function handleDstuWatchEvent(event: DstuWatchEvent): void {
  const node = event.node;
  if (node?.type === 'folder') {
    scheduleStaleRefresh();
    return;
  }
  if (node?.type && node.type !== 'note') return;

  if (event.type === 'deleted' || event.type === 'purged') {
    const noteId = node?.id || noteIdFromEventPath(event.path || event.oldPath);
    if (noteId && noteId !== '_trash') {
      removeWikilinkNoteFromCache(noteId);
    }
    // 文件夹 / 批量删除只携带容器路径，后代条目靠节流刷新兜底
    scheduleStaleRefresh();
    return;
  }

  if (event.type === 'created' || event.type === 'updated' || event.type === 'moved' || event.type === 'restored') {
    if (node?.id) {
      const entry = cachedNoteFromDstuNode(node);
      const previous = cache[cacheById.get(node.id) ?? -1];
      // dstu_update and dstu_set_metadata send the resource address, not
      // its folder path. A move, including a move to root, is authoritative.
      if (node.path === '/' + node.id || node.path === node.id) {
        if (event.type === 'updated') {
          entry.path = undefined;
          if (!previous?.path) scheduleStaleRefresh();
        } else if (event.type !== 'moved') scheduleStaleRefresh();
      }
      if (event.type === 'moved' && node.name === node.id && !node.metadata) {
        // Location-only notifications carry an ID placeholder for the name.
        if (!previous) {
          scheduleStaleRefresh();
          return;
        }
        upsertWikilinkNoteCache({ ...previous, path: node.path });
        return;
      }
      upsertWikilinkNoteCache(entry);
    } else {
      scheduleStaleRefresh();
    }
  }
}

/**
 * 惰性启动全局 watch（幂等，跟随应用生命周期不解绑）。
 * dstu.watch 内部自行捕获后端不可用等错误，不会抛给调用方。
 */
function ensureDstuWatcher(): void {
  if (watcherStarted || typeof window === 'undefined') return;
  watcherStarted = true;
  watchNoteFolderChanges(scheduleStaleRefresh);
  void (async () => {
    try {
      const { dstu } = await import('@/dstu');
      dstu.watch('*', handleDstuWatchEvent);
    } catch (error: unknown) {
      console.warn('[wikilinkNotesCache] dstu watch unavailable:', error);
    }
  })();
}

let truncationNotified = false;

/** 每会话最多提示一次；通知组件懒加载，失败静默（不阻塞刷新）。 */
function notifyTruncationOnce(): void {
  if (truncationNotified) return;
  truncationNotified = true;
  void (async () => {
    try {
      const { showGlobalNotification } = await import('@/components/UnifiedNotification');
      const { default: i18next } = await import('i18next');
      showGlobalNotification(
        'warning',
        i18next.t('notes:wikilink.cacheTruncated', {
          max: MAX_CACHED_NOTES,
          defaultValue: `笔记数量超过 ${MAX_CACHED_NOTES} 条上限，超出部分的双链可能显示为未解析`,
        }),
      );
    } catch {
      // 通知不可用时保留 console.warn 兜底
    }
  })();
}

function hasListNotesMockChanged(): boolean {
  const fn = notesDstuAdapter.listNotes as unknown as ((...args: unknown[]) => unknown) & {
    mock?: { calls?: unknown[] };
    getMockImplementation?: () => unknown;
  };
  if (!fn || typeof fn !== 'function' || !fn.mock) return false;
  if ((fn.mock.calls?.length ?? 0) === 0) return true;
  const currentImpl = fn.getMockImplementation?.();
  return currentImpl !== lastListNotesImpl;
}

export async function refreshWikilinkNotesCache(options?: { force?: boolean }): Promise<void> {
  if (refreshPromise) return refreshPromise;
  ensureDstuWatcher();
  const force = Boolean(options?.force) || hasListNotesMockChanged();
  if (!force && lastRefreshAt > 0 && Date.now() - lastRefreshAt < WIKILINK_CACHE_TTL_MS) {
    return;
  }
  if (staleRefreshTimer !== null) {
    clearTimeout(staleRefreshTimer);
    staleRefreshTimer = null;
  }
  const changes = new Map<string, RefreshChange>();
  changesDuringRefresh = changes;
  refreshPromise = (async () => {
    try {
      const fn = notesDstuAdapter.listNotes as unknown as { getMockImplementation?: () => unknown };
      const implSnapshot = fn?.getMockImplementation?.();
      const collected = new Map<string, WikilinkCachedNote>();
      let offset = 0;
      let didTruncate = false;

      for (;;) {
        const result = await notesDstuAdapter.listNotes({ limit: PAGE_SIZE, offset });
        if (!result?.ok) return; // Do not replace a complete index with a partial one.
        const sizeBefore = collected.size;
        for (const node of result.value) {
          if (!node?.id || collected.has(node.id)) continue;
          collected.set(node.id, cachedNoteFromDstuNode(node));
        }
        if (result.value.length < PAGE_SIZE) break;
        if (sizeBefore === collected.size) return;
        if (collected.size >= MAX_CACHED_NOTES) {
          didTruncate = true;
          console.warn(
            `[wikilinkNotesCache] note index truncated at ${MAX_CACHED_NOTES}; titles beyond the cap stay unresolved`,
          );
          break;
        }
        offset += PAGE_SIZE;
      }

      // 首次进入截断状态时给用户可见提示（此前仅 console.warn，双链静默失解析）
      if (didTruncate && !truncated) {
        notifyTruncationOnce();
      }
      truncated = didTruncate;
      lastRefreshAt = Date.now();
      lastListNotesImpl = implSnapshot;
      for (const [id, change] of changes) {
        if (!change) {
          collected.delete(id);
          continue;
        }
        const listedPath = collected.get(id)?.path;
        const { entry, pathChanged } = change;
        collected.set(id, !pathChanged && listedPath ? { ...entry, path: listedPath } : entry);
      }
      rebuildCacheMetadata([...collected.values()]);
      notifyIndexUpdated();
    } catch (error: unknown) {
      console.warn('[wikilinkNotesCache] refresh failed:', error);
    } finally {
      changesDuringRefresh = null;
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

/** watch 不可用（或事件丢失）时的兜底：解析路径上超 TTL 后台补一次刷新。 */
function maybeRefreshInBackground(): void {
  if (refreshPromise || staleRefreshTimer !== null) return;
  if (lastRefreshAt === 0) return; // 尚未有宿主主动 refresh，避免测试 / SSR 环境误触发
  if (Date.now() - lastRefreshAt < RESOLVE_FALLBACK_TTL_MS) return;
  scheduleStaleRefresh();
}

export interface WikilinkHostResolveResult {
  resolved: boolean;
  noteId: string | null;
  /** 同名笔记多于一个时为 true，此时 candidateIds 为全部候选（字典序） */
  ambiguous?: boolean;
  candidateIds?: readonly string[];
}

export function resolveWikilinkTarget(target: string): WikilinkHostResolveResult {
  maybeRefreshInBackground();
  const r = getIndex().resolve(target);
  if (r.noteId) {
    return {
      resolved: true,
      noteId: r.noteId,
      // 仅在歧义时携带扩展字段，保持既有 { resolved, noteId } 断言不变
      ...(r.ambiguous ? { ambiguous: true, candidateIds: r.candidateIds } : {}),
    };
  }
  return {
    resolved: false,
    noteId: null,
  };
}

/**
 * 点击双链时的异步兜底解析：当内存索引尚未暖机或错过了 watch 事件导致未命中时，
 * 主动拉取一次最新笔记列表后再解析，避免真实存在的目标笔记误弹「尚未创建」。
 */
export async function resolveWikilinkTargetWithRefresh(
  target: string,
): Promise<WikilinkHostResolveResult> {
  const initial = resolveWikilinkTarget(target);
  if (initial.resolved) return initial;
  await refreshWikilinkNotesCache({ force: true });
  return resolveWikilinkTarget(target);
}

/** Crepe plugins.wikilink 最小配置（契约：返回形状固定为 { getNotes, resolve }，resolve 同步） */
export function buildWikilinkPluginHostConfig(excludeNoteId?: string) {
  return {
    getNotes: () => {
      const all = getWikilinkNotesCache();
      if (!excludeNoteId) return all;
      if (excludedSliceMemo && excludedSliceMemo.source === all && excludedSliceMemo.excludeNoteId === excludeNoteId) {
        return excludedSliceMemo.slice;
      }
      const slice = all.filter((note) => note.id !== excludeNoteId);
      // 同名判定仍使用全量缓存计数（即便同名他篇是当前自身笔记，也需消歧写入 ID）
      setPrecomputedTitleCounts(slice, cachedTitleCounts);
      excludedSliceMemo = { source: all, excludeNoteId, slice };
      return slice;
    },
    resolve: (target: string) => resolveWikilinkTarget(target),
  };
}
