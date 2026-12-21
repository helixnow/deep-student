/**
 * 本地草稿持久化：localStorage 主通道 + sessionStorage 降级（读取取较新一份）。
 */

import i18next from 'i18next';
import type { MindMapDocument, MindMapNode, LayoutDirection, EdgeType, MindMapViewType, SpacingTier } from '../types';
import type { MindMapConflictSnapshot } from './mindmapStoreTypes';
import { showGlobalNotification } from '@/components/UnifiedNotification';

const DRAFT_KEY_PREFIX = 'mindmap:draft:';
const CONFLICT_KEY_PREFIX = 'mindmap:conflict:';
const INLINE_IMAGE_STRIP_THRESHOLD_CHARS = 4_096;
const DRAFT_ERROR_TOAST_COOLDOWN_MS = 30_000;
const lastDraftErrorToastByMap = new Map<string, number>();
const memoryConflictByMap = new Map<string, MindMapPersistedConflictPayload>();

export interface MindMapDraftPayload {
  mindmapId: string;
  /** 标识单次写入，允许多窗口在同一毫秒写同一张图，旧草稿无此字段。 */
  draftId?: string;
  /** 配额不足时移除了部分内联图片，只能供用户手动恢复。 */
  compact?: boolean;
  document: MindMapDocument;
  currentView: MindMapViewType;
  focusedNodeId: string | null;
  savedAt: string;
  baseUpdatedAt?: string;
  layoutId?: string;
  layoutDirection?: LayoutDirection;
  styleId?: string;
  edgeType?: EdgeType;
  spacingTier?: SpacingTier;
  taperedEdges?: boolean;
}

export interface MindMapPersistedConflictPayload extends MindMapConflictSnapshot {
  savedAt: string;
}

/** 访问 storage 本身也可能抛 SecurityError（隐私模式等），统一吞掉 */
const getDraftStorage = (): Storage | null => {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

const getDraftSessionStorage = (): Storage | null => {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

const getDraftKey = (mindmapId: string): string => `${DRAFT_KEY_PREFIX}${mindmapId}`;
const getConflictKey = (mindmapId: string): string => `${CONFLICT_KEY_PREFIX}${mindmapId}`;

/**
 * 剥离大图首开自动折叠产生的纯瞬态 `collapsed: true` 标记（结构共享写时复制）：
 * - 未被自动折叠触碰的子树保持 100% 原始引用；
 * - 避免用户仅改标题/主题/其它节点后保存时，将未触碰分支的瞬态折叠误写入 SQLite 持久层。
 */
export function stripTransientAutoFoldsFromDocument(
  doc: MindMapDocument,
  transientIds: ReadonlySet<string>,
): MindMapDocument {
  if (transientIds.size === 0) {
    return doc;
  }

  const walk = (node: MindMapNode): MindMapNode => {
    let anyChildChanged = false;
    let nextChildren = node.children;
    if (node.children.length > 0) {
      const mapped = new Array<MindMapNode>(node.children.length);
      for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i];
        const nextChild = walk(child);
        if (nextChild !== child) {
          anyChildChanged = true;
        }
        mapped[i] = nextChild;
      }
      if (anyChildChanged) {
        nextChildren = mapped;
      }
    }

    const shouldStripCollapsed = transientIds.has(node.id) && node.collapsed === true;
    if (!shouldStripCollapsed && !anyChildChanged) {
      return node;
    }

    const { collapsed: _dropped, ...rest } = node;
    if (shouldStripCollapsed) {
      return {
        ...rest,
        children: nextChildren,
      };
    }
    return {
      ...node,
      children: nextChildren,
    };
  };

  const cleanedRoot = walk(doc.root);
  if (cleanedRoot === doc.root) {
    return doc;
  }
  return {
    ...doc,
    root: cleanedRoot,
  };
}

const isInlineDataImageOversized = (src: string | undefined): boolean =>
  Boolean(src && src.startsWith('data:image/') && src.length > INLINE_IMAGE_STRIP_THRESHOLD_CHARS);

function stripOversizedInlineImagesFromNode(node: MindMapNode): { node: MindMapNode; stripped: boolean } {
  let stripped = false;
  let nextImages = node.images;
  if (node.images?.some((img) => isInlineDataImageOversized(img.src))) {
    stripped = true;
    const filtered = node.images.filter((img) => !isInlineDataImageOversized(img.src));
    nextImages = filtered.length > 0 ? filtered : undefined;
  }

  let nextExcerpts = node.excerpts;
  if (node.excerpts?.some((slot) => isInlineDataImageOversized(slot.imageDataUrl))) {
    stripped = true;
    nextExcerpts = node.excerpts.map((slot) => {
      if (!isInlineDataImageOversized(slot.imageDataUrl)) return slot;
      const { imageDataUrl: _dropped, ...rest } = slot;
      return rest;
    });
  }

  let childrenChanged = false;
  const nextChildren = node.children.map((child) => {
    const res = stripOversizedInlineImagesFromNode(child);
    if (res.stripped) childrenChanged = true;
    return res.node;
  });

  if (!stripped && !childrenChanged) {
    return { node, stripped: false };
  }

  const nextNode: MindMapNode = {
    ...node,
    children: childrenChanged ? nextChildren : node.children,
  };
  if (nextImages !== node.images) {
    if (nextImages) nextNode.images = nextImages;
    else delete nextNode.images;
  }
  if (nextExcerpts !== node.excerpts) {
    nextNode.excerpts = nextExcerpts;
  }
  return { node: nextNode, stripped: true };
}

function buildCompactDraftPayload(payload: MindMapDraftPayload): MindMapDraftPayload | null {
  const rootRes = stripOversizedInlineImagesFromNode(payload.document.root);
  let stagingStripped = false;
  let nextStaging = payload.document.stagingExcerpts;
  if (payload.document.stagingExcerpts?.some((item) => isInlineDataImageOversized(item.imageDataUrl))) {
    stagingStripped = true;
    nextStaging = payload.document.stagingExcerpts.map((item) => {
      if (!isInlineDataImageOversized(item.imageDataUrl)) return item;
      const { imageDataUrl: _dropped, ...rest } = item;
      return rest;
    });
  }
  if (!rootRes.stripped && !stagingStripped) return null;
  return {
    ...payload,
    compact: true,
    document: {
      ...payload.document,
      root: rootRes.node,
      ...(stagingStripped ? { stagingExcerpts: nextStaging } : {}),
    },
  };
}

function notifyDraftSaveFailureThrottled(mindmapId: string): void {
  const now = Date.now();
  const prev = lastDraftErrorToastByMap.get(mindmapId) ?? -Infinity;
  if (now - prev < DRAFT_ERROR_TOAST_COOLDOWN_MS) return;
  lastDraftErrorToastByMap.set(mindmapId, now);
  showGlobalNotification('error', i18next.t('mindmap:store.draftSaveFailed'));
}

const readDraftFromStorage = (
  storage: Storage | null,
  mindmapId: string,
): MindMapDraftPayload | null => {
  if (!storage) return null;
  try {
    const raw = storage.getItem(getDraftKey(mindmapId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MindMapDraftPayload;
    if (parsed?.mindmapId !== mindmapId || !parsed.document?.root?.id || !Array.isArray(parsed.document.root.children)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

/**
 * 读取草稿：localStorage 与 sessionStorage（写失败时的降级目标）都读，
 * 取 savedAt 更新的一份——否则降级写入的新草稿会被旧的 localStorage 草稿盖掉。
 */
export const readDraft = (mindmapId: string): MindMapDraftPayload | null => {
  const local = readDraftFromStorage(getDraftStorage(), mindmapId);
  const session = readDraftFromStorage(getDraftSessionStorage(), mindmapId);
  if (!local) return session;
  if (!session) return local;
  const localAt = Date.parse(local.savedAt || '');
  const sessionAt = Date.parse(session.savedAt || '');
  if (Number.isNaN(sessionAt)) return local;
  if (Number.isNaN(localAt)) return session;
  // 同一毫秒连续写入时，主通道成功会清掉 session，仍存在的降级副本是后一次写入。
  return sessionAt >= localAt ? session : local;
};

/** 仅完整落盘时返回 true。精简副本可供救急，仍需在下次同步时重试原图。 */
export const writeDraft = (payload: MindMapDraftPayload): boolean => {
  const storage = getDraftStorage();
  const session = getDraftSessionStorage();
  const key = getDraftKey(payload.mindmapId);

  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch (serializeError) {
    console.error('[MindMapStore] Failed to serialize draft payload:', serializeError);
    notifyDraftSaveFailureThrottled(payload.mindmapId);
    return false;
  }

  if (storage) {
    try {
      storage.setItem(key, serialized);
      // 主通道成功后清掉降级副本，避免残留旧 sessionStorage 草稿参与新旧比较
      try {
        session?.removeItem(key);
      } catch {
        // ignore
      }
      return true;
    } catch (error) {
      console.error('[MindMapStore] Failed to write draft to localStorage:', error);
    }
  }

  // 尝试降级到 sessionStorage（先尝试无损全量草稿）
  if (session) {
    try {
      session.setItem(key, serialized);
      return true;
    } catch (sessionError) {
      console.error('[MindMapStore] Failed to write full draft to sessionStorage:', sessionError);
    }
  }

  // 配额溢出兜底：剥离超大内联 base64 图片（保留结构/文本/备注/imageAssetId），避免整份草稿丢失
  const compactPayload = buildCompactDraftPayload(payload);
  if (compactPayload) {
    try {
      const compactSerialized = JSON.stringify(compactPayload);
      if (storage) {
        try {
          storage.setItem(key, compactSerialized);
          try {
            session?.removeItem(key);
          } catch {
            // ignore
          }
          return false;
        } catch {
          // continue to sessionStorage fallback
        }
      }
      if (session) {
        session.setItem(key, compactSerialized);
        return false;
      }
    } catch (compactError) {
      console.error('[MindMapStore] Failed to write compact draft fallback:', compactError);
    }
  }

  notifyDraftSaveFailureThrottled(payload.mindmapId);
  return false;
};

export const removeDraftFromStorage = (mindmapId: string): void => {
  lastDraftErrorToastByMap.delete(mindmapId);
  const key = getDraftKey(mindmapId);
  try {
    getDraftStorage()?.removeItem(key);
  } catch {
    // ignore
  }
  try {
    getDraftSessionStorage()?.removeItem(key);
  } catch {
    // ignore
  }
};

// ============================================================================
// 独立冲突持久化槽（mindmap:conflict:<id>）：防重载崩溃丢稿 + 支持超配额降级与 Keep Both
// ============================================================================

function buildCompactConflictPayload(
  payload: MindMapPersistedConflictPayload,
): MindMapPersistedConflictPayload | null {
  const rootRes = stripOversizedInlineImagesFromNode(payload.document.root);
  let stagingStripped = false;
  let nextStaging = payload.document.stagingExcerpts;
  if (payload.document.stagingExcerpts?.some((item) => isInlineDataImageOversized(item.imageDataUrl))) {
    stagingStripped = true;
    nextStaging = payload.document.stagingExcerpts.map((item) => {
      if (!isInlineDataImageOversized(item.imageDataUrl)) return item;
      const { imageDataUrl: _dropped, ...rest } = item;
      return rest;
    });
  }
  if (!rootRes.stripped && !stagingStripped) return null;
  return {
    ...payload,
    document: {
      ...payload.document,
      root: rootRes.node,
      ...(stagingStripped ? { stagingExcerpts: nextStaging } : {}),
    },
  };
}

function readConflictFromWebStorage(
  storage: Storage | null,
  mindmapId: string,
): MindMapPersistedConflictPayload | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(getConflictKey(mindmapId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MindMapPersistedConflictPayload;
    if (parsed?.mindmapId !== mindmapId || !parsed.document?.root?.id || !Array.isArray(parsed.document.root.children)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export const writeConflictSnapshot = (snapshot: MindMapConflictSnapshot): boolean => {
  const payload: MindMapPersistedConflictPayload = {
    ...snapshot,
    savedAt: new Date().toISOString(),
  };
  memoryConflictByMap.set(snapshot.mindmapId, payload);

  const storage = getDraftStorage();
  const session = getDraftSessionStorage();
  const key = getConflictKey(snapshot.mindmapId);

  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return true;
  }

  if (storage) {
    try {
      storage.setItem(key, serialized);
      try {
        session?.removeItem(key);
      } catch {
        // ignore
      }
      return true;
    } catch {
      // fall through to sessionStorage / compact fallback
    }
  }

  if (session) {
    try {
      session.setItem(key, serialized);
      return true;
    } catch {
      // fall through to compact fallback
    }
  }

  const compact = buildCompactConflictPayload(payload);
  if (compact) {
    try {
      const compactSerialized = JSON.stringify(compact);
      if (storage) {
        try {
          storage.setItem(key, compactSerialized);
          try {
            session?.removeItem(key);
          } catch {
            // ignore
          }
          return true;
        } catch {
          // continue
        }
      }
      if (session) {
        session.setItem(key, compactSerialized);
        return true;
      }
    } catch {
      // memoryConflictByMap still retains full snapshot for current session
    }
  }

  return true;
};

export const readConflictSnapshot = (mindmapId: string): MindMapConflictSnapshot | null => {
  const mem = memoryConflictByMap.get(mindmapId) ?? null;
  const local = readConflictFromWebStorage(getDraftStorage(), mindmapId);
  const session = readConflictFromWebStorage(getDraftSessionStorage(), mindmapId);

  const candidates = [mem, local, session].filter(
    (c): c is MindMapPersistedConflictPayload => c !== null,
  );
  if (candidates.length === 0) return null;

  let best = candidates[0];
  let bestAt = Date.parse(best.savedAt || '');
  for (let i = 1; i < candidates.length; i += 1) {
    const cur = candidates[i];
    const curAt = Date.parse(cur.savedAt || '');
    // 同一时间戳优先保留内存里的全量版本，磁盘副本可能因配额而剥离了内联图片。
    if (!Number.isNaN(curAt) && (Number.isNaN(bestAt) || curAt > bestAt)) {
      best = cur;
      bestAt = curAt;
    }
  }

  const { savedAt: _savedAt, ...snapshot } = best;
  return snapshot;
};

export const removeConflictSnapshot = (mindmapId: string): void => {
  memoryConflictByMap.delete(mindmapId);
  const key = getConflictKey(mindmapId);
  try {
    getDraftStorage()?.removeItem(key);
  } catch {
    // ignore
  }
  try {
    getDraftSessionStorage()?.removeItem(key);
  } catch {
    // ignore
  }
};

