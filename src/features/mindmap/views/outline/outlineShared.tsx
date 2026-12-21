/**
 * 大纲视图子组件共享：布局常量、类型、搜索高亮、快捷键文案、store action 快照与行级环境上下文。
 */

import { isMobilePlatform } from '@/utils/platform';
import React, { createContext, useContext, useSyncExternalStore } from 'react';
import { useMindMapStoreApi } from '../../store';
import type { MindMapStoreApi } from '../../store/mindmapStore';
import {
  splitSearchHighlights,
  type OutlineFlatNode,
  type SearchOptions,
} from '../../utils/searchFilter';
import { selectNodeExcerptMeta, type NodeExcerptMeta } from '../../utils/nodeAnchors';
import type { MindMapKeymap } from '../../utils/mindmapPreferences';
import type { OutlineCaretController } from '../../utils/outlineCaret';

export const LEVEL_INDENT = 28; // Increased indent for better hierarchy
export const NARROW_LEVEL_INDENT = 16;
export const BASE_PADDING = 12;
export const MAX_VISUAL_OUTLINE_LEVEL = 8;

export type DropPosition = 'before' | 'after' | 'inside';

export type FlatNode = OutlineFlatNode;

const noopSubscribe = () => () => {};
const DEFAULT_SEARCH_OPTIONS: SearchOptions = {};

// ============================================================================
// 全局共享粗指针媒体查询存储（全页至多挂 1 个 matchMedia change 监听器，替代每行独立监听）
// ============================================================================

const COARSE_QUERY = '(pointer: coarse)';
const coarseListeners = new Set<() => void>();
let coarseMql: MediaQueryList | null = null;
let coarseCleanup: (() => void) | null = null;

function readCoarsePointerNow(): boolean {
  return isMobilePlatform() || (typeof window !== 'undefined' && Boolean(window.matchMedia?.(COARSE_QUERY).matches));
}

function handleSharedCoarseChange(): void {
  coarseListeners.forEach((listener) => listener());
}

function subscribeSharedCoarsePointer(listener: () => void): () => void {
  coarseListeners.add(listener);
  if (coarseListeners.size === 1 && typeof window !== 'undefined' && window.matchMedia) {
    coarseMql = window.matchMedia(COARSE_QUERY);
    if (typeof coarseMql.addEventListener === 'function') {
      coarseMql.addEventListener('change', handleSharedCoarseChange);
      coarseCleanup = () => coarseMql?.removeEventListener('change', handleSharedCoarseChange);
    } else {
      coarseMql.addListener(handleSharedCoarseChange);
      coarseCleanup = () => coarseMql?.removeListener(handleSharedCoarseChange);
    }
  }
  return () => {
    coarseListeners.delete(listener);
    if (coarseListeners.size === 0 && coarseCleanup) {
      coarseCleanup();
      coarseCleanup = null;
      coarseMql = null;
    }
  };
}

export function useSharedOutlineCoarsePointer(): boolean {
  return useSyncExternalStore(
    subscribeSharedCoarsePointer,
    readCoarsePointerNow,
    () => false,
  );
}

// ============================================================================
// 大纲行共享环境上下文（OutlineView 提供后，行组件零重复 Store / MediaQuery 订阅）
// ============================================================================

export interface OutlineRowEnv {
  reciteMode: boolean;
  isCoarsePointer: boolean;
  searchOptions: SearchOptions;
  excerptById: ReadonlyMap<string, NodeExcerptMeta>;
  caret: OutlineCaretController;
  addNode: OutlineStoreActions['addNode'];
  requestEdit: (nodeId: string, offset: number) => void;
  takeEditRequest: (nodeId: string) => boolean;
  measureRowRef?: (nodeId: string, el: HTMLElement | null) => void;
  touchEditHostRef?: React.RefObject<HTMLDivElement | null>;
}

export const OutlineRowEnvContext = createContext<OutlineRowEnv | null>(null);

export function useOutlineCoarsePointer(env: OutlineRowEnv | null): boolean {
  return useSyncExternalStore(
    env ? noopSubscribe : subscribeSharedCoarsePointer,
    () => (env ? env.isCoarsePointer : readCoarsePointerNow()),
    () => false,
  );
}

export function useOutlineReciteMode(
  storeApi: MindMapStoreApi,
  env: OutlineRowEnv | null,
): boolean {
  return useSyncExternalStore(
    env ? noopSubscribe : storeApi.subscribe,
    () => (env ? env.reciteMode : storeApi.getState().reciteMode),
    () => false,
  );
}

export function useOutlineNodeExcerpt(
  storeApi: MindMapStoreApi,
  nodeId: string,
  env: OutlineRowEnv | null,
): NodeExcerptMeta | null {
  return useSyncExternalStore(
    env ? noopSubscribe : storeApi.subscribe,
    () =>
      env
        ? (env.excerptById.get(nodeId) ?? null)
        : selectNodeExcerptMeta(storeApi.getState().document.root, nodeId),
    () => null,
  );
}

export function useOutlineSearchOptions(
  storeApi: MindMapStoreApi,
  env: OutlineRowEnv | null,
): SearchOptions {
  return useSyncExternalStore(
    env ? noopSubscribe : storeApi.subscribe,
    () => (env ? env.searchOptions : (storeApi.getState().searchOptions ?? DEFAULT_SEARCH_OPTIONS)),
    () => DEFAULT_SEARCH_OPTIONS,
  );
}

export const SearchHighlightedText: React.FC<{
  text: string;
  query: string;
  enabled?: boolean;
}> = ({ text, query, enabled = true }) => {
  const storeApi = useMindMapStoreApi();
  const env = useContext(OutlineRowEnvContext);
  // W10：高亮与命中同用 store 的 searchOptions，OutlineView 下从共享 env 零订阅读取
  const searchOptions = useOutlineSearchOptions(storeApi, env);
  if (!enabled || !query.trim()) return <>{text}</>;
  const parts = splitSearchHighlights(text, query, searchOptions);
  return (
    <>
      {parts.map((part, i) =>
        part.match ? (
          <mark key={i} className="search-text-match">{part.text}</mark>
        ) : (
          <React.Fragment key={i}>{part.text}</React.Fragment>
        )
      )}
    </>
  );
};

const IS_MAC =
  typeof navigator !== 'undefined' &&
  /Mac|iP(hone|ad|od)/.test(navigator.platform ?? '');

export interface OutlineShortcutLabels {
  addChild: string;
  addSibling: string;
  note: string;
  toggleComplete: string | undefined;
  collapse: string;
  expand: string;
  copy: string;
  cut: string;
  paste: string;
  indent: string;
  outdent: string;
  moveUp: string;
  moveDown: string;
}

function buildOutlineShortcutLabels(keymap: MindMapKeymap): OutlineShortcutLabels {
  const mod = IS_MAC ? '⌘' : 'Ctrl+';
  const alt = IS_MAC ? '⌥' : 'Alt+';
  const shift = IS_MAC ? '⇧' : 'Shift+';
  const isClassic = keymap === 'classic';
  return {
    addChild: isClassic ? `${shift}${mod}Enter` : `${mod}Enter`,
    addSibling: 'Enter',
    note: isClassic ? `${shift}Enter` : `${shift}${mod}Enter`,
    toggleComplete: isClassic ? `${mod}Enter` : undefined,
    // 经典大纲键位把 Mod+[/] 留给缩放，折叠走 Alt+[/]
    collapse: isClassic ? `${alt}[` : `${mod}[`,
    expand: isClassic ? `${alt}]` : `${mod}]`,
    copy: `${mod}C`,
    cut: `${mod}X`,
    paste: `${mod}V`,
    indent: 'Tab',
    outdent: `${shift}Tab`,
    moveUp: `${mod}↑`,
    moveDown: `${mod}↓`,
  };
}

const SHORTCUT_LABELS_CACHE: Record<MindMapKeymap, OutlineShortcutLabels> = {
  'deep-student': buildOutlineShortcutLabels('deep-student'),
  classic: buildOutlineShortcutLabels('classic'),
};

/** 「⋯」菜单快捷键文案：随 keymap（deep-student / classic）与平台变化（模块级常量零分配） */
export function getOutlineShortcutLabels(keymap: MindMapKeymap): OutlineShortcutLabels {
  return SHORTCUT_LABELS_CACHE[keymap] ?? SHORTCUT_LABELS_CACHE['deep-student'];
}

function extractOutlineStoreActions(storeApi: MindMapStoreApi) {
  const {
    updateNode,
    updateNodesBatch,
    addNode,
    deleteNode,
    deleteNodes,
    moveNode,
    moveNodes,
    toggleCollapse,
    collapseAll,
    expandAll,
    collapseSubtree,
    expandSubtree,
    collapseToDepth,
    setFocusedNodeId,
    indentNode,
    outdentNode,
    indentNodes,
    outdentNodes,
    splitNode,
    mergeWithPrevious,
    mergeNextIntoCurrent,
    copyNodes,
    cutNodes,
    pasteNodes,
    revealBlank,
    markBlanksPresented,
    addBlankRange,
    removeBlankRange,
    blankBranchNodes,
    removeNodeRef,
    addNodeRef,
    removeNodeAnchor,
    removeNodeExcerptSlot,
    setNodeCardNote,
    toggleNodeExpandedCard,
    toggleNodeFlashcard,
    pasteMarkdownChildren,
    setSelection,
    setSelectionAnchorId,
    setViewRootId,
    toggleCompleted,
  } = storeApi.getState();

  return {
    updateNode,
    updateNodesBatch,
    addNode,
    deleteNode,
    deleteNodes,
    moveNode,
    moveNodes,
    toggleCollapse,
    collapseAll,
    expandAll,
    collapseSubtree,
    expandSubtree,
    collapseToDepth,
    setFocusedNodeId,
    indentNode,
    outdentNode,
    indentNodes,
    outdentNodes,
    splitNode,
    mergeWithPrevious,
    mergeNextIntoCurrent,
    copyNodes,
    cutNodes,
    pasteNodes,
    revealBlank,
    markBlanksPresented,
    addBlankRange,
    removeBlankRange,
    blankBranchNodes,
    removeNodeRef,
    addNodeRef,
    removeNodeAnchor,
    removeNodeExcerptSlot,
    setNodeCardNote,
    toggleNodeExpandedCard,
    toggleNodeFlashcard,
    pasteMarkdownChildren,
    setSelection,
    setSelectionAnchorId,
    setViewRootId,
    toggleCompleted,
  };
}

export type OutlineStoreActions = ReturnType<typeof extractOutlineStoreActions>;

const actionsByStoreCache = new WeakMap<MindMapStoreApi, OutlineStoreActions>();

/**
 * 按 store 实例 WeakMap 缓存全部稳定 action 引用：
 * 避免每行挂载时重复分配 30+ 字段对象，也避免用 useMindMapStore 订阅静态 action。
 */
export function useOutlineStoreActions(): OutlineStoreActions {
  const storeApi = useMindMapStoreApi();
  let cached = actionsByStoreCache.get(storeApi);
  if (!cached) {
    cached = extractOutlineStoreActions(storeApi);
    actionsByStoreCache.set(storeApi, cached);
  }
  return cached;
}
