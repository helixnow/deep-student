/**
 * ACR 笔记会话绑定 — R1-13
 *
 * note 窗聚焦（focusStack 栈顶 typeId==='note'）时，把 instanceKey（= resourceId）
 * 写入当前 chat 会话 store 的 modeState.canvasNoteId，供 TauriAdapter 发送时
 * 作为 Canvas/笔记工具的默认目标。
 *
 * 绑定路径选择：直接 `sessionManager.get(currentSessionId).getState().updateModeState`
 * （比 CustomEvent `canvas:note-changed` 更干净——后者主要服务 legacy NotesContext UI，
 * 且 useCanvasContextRef 已注释停用）。
 *
 * @see docs/dev/acr/DESIGN.md §5.2
 * @see docs/dev/acr/ROUND1.md R1-13
 */
import { sessionManager } from '@/features/chat/core/session';
import {
  getMindMapStoreForResource,
  getMindMapStoreForWindow,
} from '@/features/mindmap';
import { isContentDirty } from '@/features/workbench/apps/content/contentDirtyRegistry';
import {
  getWorkspaceActiveResource,
  getWorkspaceResourcesForWindow,
  subscribeWorkspaceState,
} from '@/features/workbench/apps/notes/workspaceRegistry';
import { isWindowDirty } from '@/features/workbench/core/windowCloseGuard';
import { useWindowStore } from '@/features/workbench/core/windowStore';
import {
  clearCompanionBySurface,
  clearCompanionForSession,
  getWorkbenchMindmapWindow,
  recordFocusedCompanion,
  registerActiveChatScopeResolver,
  registerWorkbenchCompanionProvider,
  syncCompanionSessionScope,
  type CompanionDescriptor,
  type VisibleCompanionEntry,
} from '@/shared/study-space/companionContext';
import { isWorkbenchHostEnabled } from '@/shared/workbenchHost';

/** 最近一次写入的 noteId，避免 focusStack 无关抖动重复 updateModeState */
let lastBoundNoteId: string | null | undefined;
let lastBoundSessionId: string | null | undefined;
/** 最近一次非空的笔记 ID，供用户切到对话窗口点击生成式 UI 卡片时兜底定位目标笔记 */
let lastActiveCanvasNoteId: string | null = null;

/**
 * 仅从当前桌面上已打开（非最小化/未关闭）的笔记窗口解析活跃笔记 ID。
 * 供用户在对话窗口输入提问时，自动作为 Canvas 笔记工具的默认目标（不消费关闭后的历史残留）。
 */
export function resolveOpenDesktopCanvasNoteId(): string | undefined {
  const { windows, focusStack } = useWindowStore.getState();
  const focused = resolveFocusedNoteId(windows, focusStack);
  if (focused) return focused;
  for (let i = focusStack.length - 1; i >= 0; i -= 1) {
    const win = windows[focusStack[i]!];
    if (!win || win.minimized) continue;
    if (win.typeId === 'notes') {
      const active = getWorkspaceActiveResource(win.id);
      if (active?.type === 'note' && active.id) return active.id;
    } else if (win.typeId === 'note' && typeof win.instanceKey === 'string' && win.instanceKey.length > 0) {
      return win.instanceKey;
    }
  }
  for (const win of Object.values(windows)) {
    if (win.minimized) continue;
    if (win.typeId === 'notes') {
      const active = getWorkspaceActiveResource(win.id);
      if (active?.type === 'note' && active.id) return active.id;
    } else if (win.typeId === 'note' && typeof win.instanceKey === 'string' && win.instanceKey.length > 0) {
      return win.instanceKey;
    }
  }
  return undefined;
}

/**
 * 解析当前桌面中活跃或最近打开的笔记 ID（先看 focusStack 聚焦窗，再看任意打开的 notes/note 窗，最后兜底最近绑定）。
 * 注意：不影响 `modeState.canvasNoteId` 在失焦时置 null 的现有契约。
 */
export function resolveActiveOrLastCanvasNoteId(): string | undefined {
  const { windows, focusStack } = useWindowStore.getState();
  const focused = resolveFocusedNoteId(windows, focusStack);
  if (focused) return focused;
  for (let i = focusStack.length - 1; i >= 0; i -= 1) {
    const win = windows[focusStack[i]!];
    if (!win) continue;
    if (win.typeId === 'notes') {
      const active = getWorkspaceActiveResource(win.id);
      if (active?.type === 'note' && active.id) return active.id;
    } else if (win.typeId === 'note' && typeof win.instanceKey === 'string' && win.instanceKey.length > 0) {
      return win.instanceKey;
    }
  }
  for (const win of Object.values(windows)) {
    if (win.typeId === 'notes') {
      const active = getWorkspaceActiveResource(win.id);
      if (active?.type === 'note' && active.id) return active.id;
    } else if (win.typeId === 'note' && typeof win.instanceKey === 'string' && win.instanceKey.length > 0) {
      return win.instanceKey;
    }
  }
  return lastActiveCanvasNoteId ?? undefined;
}

/**
 * 将 noteId 同步到当前会话 modeState.canvasNoteId。
 * 无当前会话 / store 未就绪时静默跳过。
 */
function bindCanvasNoteId(noteId: string | null): void {
  if (noteId) lastActiveCanvasNoteId = noteId;
  const sessionId = sessionManager.getCurrentSessionId();
  if (lastBoundNoteId === noteId && lastBoundSessionId === sessionId) return;
  lastBoundNoteId = noteId;
  lastBoundSessionId = sessionId;
  if (!sessionId) return;
  const store = sessionManager.get(sessionId);
  if (!store) return;

  const current = store.getState().modeState?.canvasNoteId;
  const currentNormalized =
    typeof current === 'string' && current.length > 0 ? current : null;
  if (currentNormalized === noteId) return;

  store.getState().updateModeState({ canvasNoteId: noteId });
}

function resolveCurrentChatScope(): { sessionId: string | null; spaceId: string | null } {
  const sessionId = sessionManager.getCurrentSessionId();
  if (!sessionId) {
    return { sessionId: null, spaceId: null };
  }
  const store = sessionManager.get(sessionId);
  const groupId = store?.getState().groupId;
  return {
    sessionId,
    spaceId: typeof groupId === 'string' && groupId.trim().length > 0 ? groupId.trim() : null,
  };
}

function resolveWindowCompanionEntry(
  win: ReturnType<typeof useWindowStore.getState>['windows'][string] | undefined,
  focusStack: readonly string[],
): VisibleCompanionEntry | null {
  if (!win || win.minimized) return null;
  const focusRank = focusStack.indexOf(win.id);
  const focused = focusStack.length > 0 && focusStack[focusStack.length - 1] === win.id;

  if (win.typeId === 'note') {
    const id = typeof win.instanceKey === 'string' ? win.instanceKey.trim() : '';
    if (!id) return null;
    return {
      kind: 'note',
      id,
      title: win.title,
      surfaceId: win.id,
      source: 'workbench',
      focused,
      focusRank,
      dirty: isWindowDirty(win.id) || isContentDirty('note', id),
    };
  }

  if (win.typeId === 'mindmap') {
    const mmWin = getWorkbenchMindmapWindow(win.id);
    const id = (mmWin?.resourceId || (typeof win.instanceKey === 'string' ? win.instanceKey : '')).trim();
    if (!id) return null;
    const store = getMindMapStoreForWindow(win.id, id) ?? getMindMapStoreForResource(id);
    const storeState = store?.getState();
    const selectedNodeId = storeState?.focusedNodeId ?? storeState?.selection[0] ?? mmWin?.selectedNodeId ?? null;
    const revision = storeState?.metadata?.updatedAt ?? mmWin?.revision ?? null;
    const dirty = Boolean(
      storeState?.isDirty || mmWin?.dirty || isWindowDirty(win.id) || isContentDirty('mindmap', id),
    );
    const title = storeState?.metadata?.title || mmWin?.title || win.title;
    return {
      kind: 'mindmap',
      id,
      title,
      surfaceId: win.id,
      source: 'workbench',
      focused,
      focusRank,
      selectedNodeId,
      revision,
      dirty,
    };
  }

  if (win.typeId === 'notes') {
    const active = getWorkspaceActiveResource(win.id);
    if (!active?.id) return null;
    const details = getWorkspaceResourcesForWindow(win.id).find(
      (entry) => entry.type === active.type && entry.id === active.id,
    );
    if (active.type === 'note') {
      const dirty =
        details?.saveState === 'dirty' ||
        details?.saveState === 'saving' ||
        isContentDirty('note', active.id) ||
        isWindowDirty(win.id);
      return {
        kind: 'note',
        id: active.id,
        title: details?.title || win.title,
        surfaceId: win.id,
        source: 'workbench',
        focused,
        focusRank,
        dirty,
      };
    }
    if (active.type === 'mindmap') {
      const store = getMindMapStoreForWindow(win.id, active.id) ?? getMindMapStoreForResource(active.id);
      const storeState = store?.getState();
      const selectedNodeId = storeState?.focusedNodeId ?? storeState?.selection[0] ?? null;
      const revision = storeState?.metadata?.updatedAt ?? null;
      const dirty = Boolean(
        storeState?.isDirty ||
          details?.saveState === 'dirty' ||
          details?.saveState === 'saving' ||
          isContentDirty('mindmap', active.id) ||
          isWindowDirty(win.id),
      );
      return {
        kind: 'mindmap',
        id: active.id,
        title: storeState?.metadata?.title || details?.title || win.title,
        surfaceId: win.id,
        source: 'workbench',
        focused,
        focusRank,
        selectedNodeId,
        revision,
        dirty,
      };
    }
  }

  return null;
}

export function listVisibleWorkbenchCompanions(): VisibleCompanionEntry[] {
  const { windows, focusStack } = useWindowStore.getState();
  const entries: VisibleCompanionEntry[] = [];
  for (const win of Object.values(windows)) {
    const entry = resolveWindowCompanionEntry(win, focusStack);
    if (entry) entries.push(entry);
  }
  return entries;
}

export function resolveOpenDesktopCompanion(): CompanionDescriptor | undefined {
  const { windows, focusStack } = useWindowStore.getState();
  for (let i = focusStack.length - 1; i >= 0; i -= 1) {
    const entry = resolveWindowCompanionEntry(windows[focusStack[i]!], focusStack);
    if (entry) {
      return {
        kind: entry.kind,
        id: entry.id,
        ...(entry.selectedNodeId !== undefined ? { selectedNodeId: entry.selectedNodeId } : {}),
        ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
        ...(entry.dirty !== undefined ? { dirty: entry.dirty } : {}),
      };
    }
  }
  for (const win of Object.values(windows)) {
    const entry = resolveWindowCompanionEntry(win, focusStack);
    if (entry) {
      return {
        kind: entry.kind,
        id: entry.id,
        ...(entry.selectedNodeId !== undefined ? { selectedNodeId: entry.selectedNodeId } : {}),
        ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
        ...(entry.dirty !== undefined ? { dirty: entry.dirty } : {}),
      };
    }
  }
  return undefined;
}

/**
 * 从 focusStack 栈顶解析活跃伴随窗口（note 或 mindmap）；非伴随或最小化 → null。
 */
function resolveFocusedCompanion(
  windows: ReturnType<typeof useWindowStore.getState>['windows'],
  focusStack: string[],
): VisibleCompanionEntry | null {
  const topId = focusStack.length > 0 ? focusStack[focusStack.length - 1] : null;
  if (!topId) return null;
  return resolveWindowCompanionEntry(windows[topId], focusStack);
}

/**
 * 从 focusStack 栈顶解析 note 窗的 instanceKey；非 note 或无窗 → null。
 */
function resolveFocusedNoteId(
  windows: ReturnType<typeof useWindowStore.getState>['windows'],
  focusStack: string[],
): string | null {
  const focused = resolveFocusedCompanion(windows, focusStack);
  return focused?.kind === 'note' ? focused.id : null;
}

/**
 * 订阅 windowStore.focusStack：栈顶为 note/mindmap 窗时同步伴随上下文与 canvasNoteId。
 * 返回退订函数（供 registerAllDrivers / StageManager 生命周期调用）。
 */
export function setupNoteBinding(): () => void {
  lastBoundNoteId = undefined;
  lastBoundSessionId = undefined;

  const unregisterScope = registerActiveChatScopeResolver(resolveCurrentChatScope);
  const unregisterProvider = registerWorkbenchCompanionProvider({
    isActive: () => isWorkbenchHostEnabled() || Object.keys(useWindowStore.getState().windows).length > 0,
    listVisibleCompanions: listVisibleWorkbenchCompanions,
  });

  const sync = () => {
    const { windows, focusStack } = useWindowStore.getState();
    const { sessionId, spaceId } = resolveCurrentChatScope();
    if (sessionId) {
      syncCompanionSessionScope(sessionId, spaceId);
    }
    const focused = resolveFocusedCompanion(windows, focusStack);
    if (focused) {
      recordFocusedCompanion({
        sessionId,
        spaceId,
        kind: focused.kind,
        id: focused.id,
        surfaceId: focused.surfaceId,
      });
    }
    bindCanvasNoteId(focused?.kind === 'note' ? focused.id : null);
  };

  // 启动时同步一次（可能已有 note/mindmap 窗在栈顶）
  sync();

  const unsubscribe = useWindowStore.subscribe((state, prev) => {
    if (state.focusStack === prev.focusStack && state.windows === prev.windows) {
      return;
    }
    if (state.windows !== prev.windows) {
      for (const [id, prevWin] of Object.entries(prev.windows)) {
        const nextWin = state.windows[id];
        if (!nextWin || (!prevWin.minimized && nextWin.minimized)) {
          clearCompanionBySurface(id);
        }
      }
    }
    const nextFocused = resolveFocusedCompanion(state.windows, state.focusStack);
    const prevFocused = resolveFocusedCompanion(prev.windows, prev.focusStack);
    if (
      nextFocused?.kind !== prevFocused?.kind ||
      nextFocused?.id !== prevFocused?.id ||
      nextFocused?.surfaceId !== prevFocused?.surfaceId
    ) {
      if (nextFocused) {
        const { sessionId, spaceId } = resolveCurrentChatScope();
        recordFocusedCompanion({
          sessionId,
          spaceId,
          kind: nextFocused.kind,
          id: nextFocused.id,
          surfaceId: nextFocused.surfaceId,
        });
      }
      bindCanvasNoteId(nextFocused?.kind === 'note' ? nextFocused.id : null);
    }
  });
  const unsubscribeWorkspace = subscribeWorkspaceState(sync);
  const unsubscribeSession = sessionManager.subscribe((event) => {
    if (event.type === 'current-session-changed') {
      sync();
      return;
    }
    const maybeDestroyed = event as { type?: string; sessionId?: string };
    if (
      (maybeDestroyed.type === 'session-destroyed' || maybeDestroyed.type === 'session-deleted') &&
      typeof maybeDestroyed.sessionId === 'string'
    ) {
      clearCompanionForSession(maybeDestroyed.sessionId);
    }
  });

  return () => {
    unsubscribe();
    unsubscribeWorkspace();
    unsubscribeSession();
    unregisterProvider();
    unregisterScope();
    lastBoundNoteId = undefined;
    lastBoundSessionId = undefined;
  };
}
