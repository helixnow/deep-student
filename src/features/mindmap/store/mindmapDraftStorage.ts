/**
 * 本地草稿持久化：localStorage 主通道 + sessionStorage 降级（读取取较新一份）。
 */

import i18next from 'i18next';
import type { MindMapDocument, MindMapNode, LayoutDirection, EdgeType, MindMapViewType } from '../types';
import { showGlobalNotification } from '@/components/UnifiedNotification';

const DRAFT_KEY_PREFIX = 'mindmap:draft:';
const INLINE_IMAGE_STRIP_THRESHOLD_CHARS = 4_096;
const DRAFT_ERROR_TOAST_COOLDOWN_MS = 30_000;
const lastDraftErrorToastByMap = new Map<string, number>();

export interface MindMapDraftPayload {
  mindmapId: string;
  document: MindMapDocument;
  currentView: MindMapViewType;
  focusedNodeId: string | null;
  savedAt: string;
  baseUpdatedAt?: string;
  layoutId?: string;
  layoutDirection?: LayoutDirection;
  styleId?: string;
  edgeType?: EdgeType;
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
    if (!parsed?.document?.root?.id || !Array.isArray(parsed.document.root.children)) {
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
  return sessionAt > localAt ? session : local;
};

export const writeDraft = (payload: MindMapDraftPayload): void => {
  const storage = getDraftStorage();
  const session = getDraftSessionStorage();
  const key = getDraftKey(payload.mindmapId);

  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch (serializeError) {
    console.error('[MindMapStore] Failed to serialize draft payload:', serializeError);
    notifyDraftSaveFailureThrottled(payload.mindmapId);
    return;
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
      return;
    } catch (error) {
      console.error('[MindMapStore] Failed to write draft to localStorage:', error);
    }
  }

  // 尝试降级到 sessionStorage（先尝试无损全量草稿）
  if (session) {
    try {
      session.setItem(key, serialized);
      return;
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
          return;
        } catch {
          // continue to sessionStorage fallback
        }
      }
      if (session) {
        session.setItem(key, compactSerialized);
        return;
      }
    } catch (compactError) {
      console.error('[MindMapStore] Failed to write compact draft fallback:', compactError);
    }
  }

  notifyDraftSaveFailureThrottled(payload.mindmapId);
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
