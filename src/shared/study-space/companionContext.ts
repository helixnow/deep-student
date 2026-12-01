/**
 * Split-screen companion co-vision seam across Workbench, Classic desktop, and single-pane Mobile.
 *
 * Lives in the foundation layer (`src/shared/study-space/`) with zero runtime imports from
 * higher layers so Workbench (`noteBinding.ts`, `MindmapAppWindow.tsx`), Classic
 * (`useLearningHubPageController.tsx`), and Chat (`sendOptions.ts`) can coordinate without
 * cross-feature deep imports.
 */

export type CompanionKind = 'note' | 'mindmap';

export interface CompanionDescriptor {
  kind: CompanionKind;
  id: string;
  selectedNodeId?: string | null;
  revision?: string | null;
  dirty?: boolean;
  selectionText?: string | null;
}

export interface VisibleCompanionEntry extends CompanionDescriptor {
  title?: string;
  surfaceId?: string;
  source?: 'workbench' | 'classic';
  focused?: boolean;
  focusRank?: number;
}

export interface CompanionAmbiguousChoice {
  kind: CompanionKind;
  id: string;
  title: string;
  surfaceId?: string;
}

export type CompanionResolution =
  | {
      status: 'resolved';
      companion: CompanionDescriptor;
      source: 'explicit' | 'focused' | 'single_visible' | 'mode_state';
      title?: string;
    }
  | {
      status: 'ambiguous';
      candidates: CompanionAmbiguousChoice[];
    }
  | {
      status: 'none';
    };

export interface WorkbenchMindmapWindowState {
  windowId: string;
  resourceId: string;
  title?: string;
  isActive: boolean;
  dirty?: boolean;
  selectedNodeId?: string | null;
  revision?: string | null;
}

export interface CompanionSurfaceProvider {
  isActive(): boolean;
  listVisibleCompanions(): readonly VisibleCompanionEntry[];
}

export interface ActiveChatScopeSnapshot {
  sessionId: string | null;
  spaceId: string | null;
}

export interface CompanionDisambiguationState {
  sessionId: string;
  spaceId: string | null;
  candidates: CompanionAmbiguousChoice[];
}

interface StoredExplicitCompanion {
  companion: CompanionDescriptor;
  spaceId: string | null;
  title?: string;
  surfaceId?: string;
  /** Mobile single-pane sharing stays valid after swiping back to Chat within the same session/space. */
  allowSinglePaneDetached?: boolean;
}

interface StoredFocusedCompanion {
  kind: CompanionKind;
  id: string;
  surfaceId?: string;
  spaceId: string | null;
  focusedAt: number;
}

const MAX_SELECTION_TEXT_CHARS = 1_500;

let workbenchProvider: CompanionSurfaceProvider | null = null;
let classicProvider: CompanionSurfaceProvider | null = null;
let activeChatScopeResolver: (() => ActiveChatScopeSnapshot) | null = null;
let pendingDisambiguation: CompanionDisambiguationState | null = null;

const workbenchMindmapWindows = new Map<string, WorkbenchMindmapWindowState>();
const explicitBySession = new Map<string, StoredExplicitCompanion>();
const focusedBySession = new Map<string, StoredFocusedCompanion>();
const sessionSpaceBindings = new Map<string, string | null>();
let lastGlobalFocused: StoredFocusedCompanion | null = null;
let focusSequence = 0;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function normalizeOptionalString(value: string | null | undefined, maxChars?: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (maxChars !== undefined && [...trimmed].length > maxChars) {
    return [...trimmed].slice(0, maxChars).join('');
  }
  return trimmed;
}

export function normalizeCompanionDescriptor(input: CompanionDescriptor | null | undefined): CompanionDescriptor | undefined {
  if (!input || (input.kind !== 'note' && input.kind !== 'mindmap')) {
    return undefined;
  }
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) return undefined;
  const selectedNodeId = normalizeOptionalString(input.selectedNodeId);
  const revision = normalizeOptionalString(input.revision);
  const selectionText = normalizeOptionalString(input.selectionText, MAX_SELECTION_TEXT_CHARS);
  return {
    kind: input.kind,
    id,
    ...(selectedNodeId !== undefined ? { selectedNodeId } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(typeof input.dirty === 'boolean' ? { dirty: input.dirty } : {}),
    ...(selectionText !== undefined ? { selectionText } : {}),
  };
}

export function deriveCanvasNoteIdFromCompanion(
  companion: CompanionDescriptor | null | undefined,
): string | undefined {
  const normalized = normalizeCompanionDescriptor(companion);
  return normalized?.kind === 'note' ? normalized.id : undefined;
}

export function subscribeCompanionContext(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function registerWorkbenchCompanionProvider(provider: CompanionSurfaceProvider | null): () => void {
  workbenchProvider = provider;
  notifyListeners();
  return () => {
    if (workbenchProvider === provider) {
      workbenchProvider = null;
      notifyListeners();
    }
  };
}

export function registerClassicCompanionProvider(provider: CompanionSurfaceProvider | null): () => void {
  classicProvider = provider;
  notifyListeners();
  return () => {
    if (classicProvider === provider) {
      classicProvider = null;
      notifyListeners();
    }
  };
}

export function registerActiveChatScopeResolver(
  resolver: (() => ActiveChatScopeSnapshot) | null,
): () => void {
  activeChatScopeResolver = resolver;
  return () => {
    if (activeChatScopeResolver === resolver) {
      activeChatScopeResolver = null;
    }
  };
}

export function hasActiveCompanionSurfaceProvider(): boolean {
  return Boolean(workbenchProvider?.isActive() || classicProvider?.isActive());
}

export function getActiveChatScope(): ActiveChatScopeSnapshot {
  return activeChatScopeResolver?.() ?? { sessionId: null, spaceId: null };
}

export function getPendingCompanionDisambiguation(): CompanionDisambiguationState | null {
  return pendingDisambiguation;
}

export function selectCompanionCandidate(
  sessionId: string,
  choice: CompanionAmbiguousChoice | null,
  spaceId?: string | null,
): void {
  pendingDisambiguation = null;
  if (!choice) {
    notifyListeners();
    return;
  }
  setExplicitCompanionForSession(
    sessionId,
    { kind: choice.kind, id: choice.id },
    { spaceId, title: choice.title, surfaceId: choice.surfaceId },
  );
}

export function upsertWorkbenchMindmapWindow(
  windowId: string,
  state: Omit<WorkbenchMindmapWindowState, 'windowId'>,
): void {
  const cleanId = state.resourceId.trim();
  if (!windowId || !cleanId) {
    removeWorkbenchMindmapWindow(windowId);
    return;
  }
  const prev = workbenchMindmapWindows.get(windowId);
  const next: WorkbenchMindmapWindowState = {
    windowId,
    resourceId: cleanId,
    title: state.title,
    isActive: state.isActive,
    dirty: state.dirty,
    selectedNodeId: normalizeOptionalString(state.selectedNodeId) ?? null,
    revision: normalizeOptionalString(state.revision) ?? null,
  };
  if (
    prev &&
    prev.resourceId === next.resourceId &&
    prev.title === next.title &&
    prev.isActive === next.isActive &&
    prev.dirty === next.dirty &&
    prev.selectedNodeId === next.selectedNodeId &&
    prev.revision === next.revision
  ) {
    return;
  }
  if (prev && prev.resourceId !== next.resourceId) {
    clearCompanionByResource('mindmap', prev.resourceId);
  }
  workbenchMindmapWindows.set(windowId, next);
  notifyListeners();
}

export function removeWorkbenchMindmapWindow(windowId: string): void {
  const existing = workbenchMindmapWindows.get(windowId);
  if (!existing) return;
  workbenchMindmapWindows.delete(windowId);
  clearCompanionBySurface(windowId);
  notifyListeners();
}

export function getWorkbenchMindmapWindow(windowId: string): WorkbenchMindmapWindowState | null {
  return workbenchMindmapWindows.get(windowId) ?? null;
}

export function listWorkbenchMindmapWindows(): WorkbenchMindmapWindowState[] {
  return [...workbenchMindmapWindows.values()];
}

export function syncCompanionSessionScope(sessionId: string, spaceId?: string | null): void {
  const cleanSession = sessionId.trim();
  if (!cleanSession) return;
  const normalizedSpace = spaceId?.trim() || null;
  if (!sessionSpaceBindings.has(cleanSession)) {
    sessionSpaceBindings.set(cleanSession, normalizedSpace);
    return;
  }
  const previousSpace = sessionSpaceBindings.get(cleanSession) ?? null;
  if (previousSpace !== normalizedSpace) {
    sessionSpaceBindings.set(cleanSession, normalizedSpace);
    explicitBySession.delete(cleanSession);
    focusedBySession.delete(cleanSession);
    if (lastGlobalFocused && lastGlobalFocused.spaceId !== normalizedSpace) {
      lastGlobalFocused = null;
    }
    notifyListeners();
  }
}

export function clearCompanionForSession(sessionId: string): void {
  const cleanSession = sessionId.trim();
  if (!cleanSession) return;
  const hadExplicit = explicitBySession.delete(cleanSession);
  const hadFocused = focusedBySession.delete(cleanSession);
  sessionSpaceBindings.delete(cleanSession);
  if (hadExplicit || hadFocused) {
    notifyListeners();
  }
}

export function setExplicitCompanionForSession(
  sessionId: string,
  companion: CompanionDescriptor | null,
  options?: {
    spaceId?: string | null;
    title?: string;
    surfaceId?: string;
    allowSinglePaneDetached?: boolean;
  },
): void {
  const cleanSession = sessionId.trim();
  if (!cleanSession) return;
  if (companion === null) {
    if (explicitBySession.delete(cleanSession)) {
      notifyListeners();
    }
    return;
  }
  const normalized = normalizeCompanionDescriptor(companion);
  if (!normalized) return;
  const normalizedSpace = options?.spaceId?.trim() || null;
  sessionSpaceBindings.set(cleanSession, normalizedSpace);
  explicitBySession.set(cleanSession, {
    companion: normalized,
    spaceId: normalizedSpace,
    title: options?.title,
    surfaceId: options?.surfaceId,
    allowSinglePaneDetached: options?.allowSinglePaneDetached ?? false,
  });
  notifyListeners();
}

export function recordFocusedCompanion(params: {
  sessionId?: string | null;
  spaceId?: string | null;
  kind: CompanionKind;
  id: string;
  surfaceId?: string;
}): void {
  const cleanId = params.id.trim();
  if (!cleanId) return;
  const normalizedSpace = params.spaceId?.trim() || null;
  const record: StoredFocusedCompanion = {
    kind: params.kind,
    id: cleanId,
    surfaceId: params.surfaceId,
    spaceId: normalizedSpace,
    focusedAt: ++focusSequence,
  };
  lastGlobalFocused = record;
  const cleanSession = params.sessionId?.trim();
  if (cleanSession) {
    syncCompanionSessionScope(cleanSession, normalizedSpace);
    focusedBySession.set(cleanSession, record);
  }
  notifyListeners();
}

export function clearCompanionBySurface(surfaceId: string): void {
  if (!surfaceId) return;
  let changed = false;
  for (const [sessionId, entry] of focusedBySession) {
    if (entry.surfaceId === surfaceId) {
      focusedBySession.delete(sessionId);
      changed = true;
    }
  }
  for (const [sessionId, entry] of explicitBySession) {
    if (entry.surfaceId === surfaceId && !entry.allowSinglePaneDetached) {
      explicitBySession.delete(sessionId);
      changed = true;
    }
  }
  if (lastGlobalFocused?.surfaceId === surfaceId) {
    lastGlobalFocused = null;
    changed = true;
  }
  if (changed) notifyListeners();
}

export function clearCompanionByResource(kind: CompanionKind, id: string): void {
  const cleanId = id.trim();
  if (!cleanId) return;
  let changed = false;
  for (const [sessionId, entry] of focusedBySession) {
    if (entry.kind === kind && entry.id === cleanId) {
      focusedBySession.delete(sessionId);
      changed = true;
    }
  }
  for (const [sessionId, entry] of explicitBySession) {
    if (entry.companion.kind === kind && entry.companion.id === cleanId) {
      explicitBySession.delete(sessionId);
      changed = true;
    }
  }
  if (lastGlobalFocused?.kind === kind && lastGlobalFocused.id === cleanId) {
    lastGlobalFocused = null;
    changed = true;
  }
  if (changed) notifyListeners();
}

function collectVisibleCompanions(isMobile: boolean): VisibleCompanionEntry[] {
  if (isMobile) return [];
  const raw: VisibleCompanionEntry[] = [];
  if (workbenchProvider?.isActive()) {
    raw.push(...workbenchProvider.listVisibleCompanions());
  } else if (classicProvider?.isActive()) {
    raw.push(...classicProvider.listVisibleCompanions());
  }
  const byKey = new Map<string, VisibleCompanionEntry>();
  for (const item of raw) {
    const normalized = normalizeCompanionDescriptor(item);
    if (!normalized) continue;
    const key = `${normalized.kind}:${normalized.id}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item, ...normalized });
      continue;
    }
    byKey.set(key, {
      ...existing,
      ...normalized,
      title: item.title || existing.title,
      surfaceId: item.surfaceId ?? existing.surfaceId,
      focused: Boolean(existing.focused || item.focused),
      focusRank: Math.max(existing.focusRank ?? -1, item.focusRank ?? -1),
      selectedNodeId: normalized.selectedNodeId ?? existing.selectedNodeId,
      revision: normalized.revision ?? existing.revision,
      dirty: normalized.dirty ?? existing.dirty,
      selectionText: normalized.selectionText ?? existing.selectionText,
    });
  }
  return [...byKey.values()];
}

function mergeWithLiveEntry(
  base: CompanionDescriptor,
  live: VisibleCompanionEntry | undefined,
): CompanionDescriptor {
  if (!live) return base;
  return normalizeCompanionDescriptor({
    kind: base.kind,
    id: base.id,
    selectedNodeId: live.selectedNodeId ?? base.selectedNodeId,
    revision: live.revision ?? base.revision,
    dirty: live.dirty ?? base.dirty,
    selectionText: base.selectionText ?? live.selectionText,
  })!;
}

export function isVisibleCompanionNote(noteId: string | null | undefined, isMobile = false): boolean {
  const cleanId = typeof noteId === 'string' ? noteId.trim() : '';
  if (!cleanId) return false;
  const visible = collectVisibleCompanions(isMobile);
  return visible.some((entry) => entry.kind === 'note' && entry.id === cleanId);
}

export function resolveCompanionForSend(params: {
  sessionId: string;
  spaceId?: string | null;
  isMobile?: boolean;
  modeStateCanvasNoteId?: string | null;
}): CompanionResolution {
  const cleanSession = params.sessionId.trim();
  const normalizedSpace = params.spaceId?.trim() || null;
  const isMobile = Boolean(params.isMobile);

  if (cleanSession) {
    syncCompanionSessionScope(cleanSession, normalizedSpace);
  }

  const visible = collectVisibleCompanions(isMobile);

  // 1. Prefer an explicitly shared companion for this session and space.
  if (cleanSession) {
    const explicit = explicitBySession.get(cleanSession);
    if (explicit) {
      if (explicit.spaceId !== normalizedSpace) {
        explicitBySession.delete(cleanSession);
      } else {
        const liveMatch = visible.find(
          (entry) => entry.kind === explicit.companion.kind && entry.id === explicit.companion.id,
        );
        if (liveMatch || explicit.allowSinglePaneDetached || isMobile) {
          return {
            status: 'resolved',
            companion: mergeWithLiveEntry(explicit.companion, liveMatch),
            source: 'explicit',
            title: liveMatch?.title ?? explicit.title,
          };
        }
        // Desktop explicit companion was closed or minimized: clear stale binding.
        explicitBySession.delete(cleanSession);
      }
    }
  }

  // Single-pane mobile only uses explicitly shared resources.
  if (isMobile) {
    return { status: 'none' };
  }

  if (visible.length === 0) {
    return { status: 'none' };
  }

  // 2. Currently focused visible companion window/tab.
  const directlyFocused = visible.filter((entry) => entry.focused);
  if (directlyFocused.length === 1) {
    const chosen = directlyFocused[0]!;
    return {
      status: 'resolved',
      companion: normalizeCompanionDescriptor(chosen)!,
      source: 'focused',
      title: chosen.title,
    };
  }

  // 3. Last focused visible companion beside this chat (session-scoped first, then global within same space).
  const sessionFocused = cleanSession ? focusedBySession.get(cleanSession) : undefined;
  if (sessionFocused && sessionFocused.spaceId === normalizedSpace) {
    const liveMatch = visible.find(
      (entry) => entry.kind === sessionFocused.kind && entry.id === sessionFocused.id,
    );
    if (liveMatch) {
      return {
        status: 'resolved',
        companion: normalizeCompanionDescriptor(liveMatch)!,
        source: 'focused',
        title: liveMatch.title,
      };
    }
    focusedBySession.delete(cleanSession);
  }

  if (lastGlobalFocused && (lastGlobalFocused.spaceId === normalizedSpace || lastGlobalFocused.spaceId === null)) {
    const liveMatch = visible.find(
      (entry) => entry.kind === lastGlobalFocused!.kind && entry.id === lastGlobalFocused!.id,
    );
    if (liveMatch) {
      return {
        status: 'resolved',
        companion: normalizeCompanionDescriptor(liveMatch)!,
        source: 'focused',
        title: liveMatch.title,
      };
    }
  }

  // Highest Workbench focusStack rank when strictly ordered (> -1).
  const ranked = visible.filter((entry) => typeof entry.focusRank === 'number' && entry.focusRank >= 0);
  if (ranked.length > 0) {
    const sorted = [...ranked].sort((a, b) => (b.focusRank ?? -1) - (a.focusRank ?? -1));
    const top = sorted[0]!;
    const second = sorted[1];
    if (!second || (top.focusRank ?? -1) > (second.focusRank ?? -1)) {
      return {
        status: 'resolved',
        companion: normalizeCompanionDescriptor(top)!,
        source: 'focused',
        title: top.title,
      };
    }
  }

  // 4. Single visible companion beside Chat.
  if (visible.length === 1) {
    const single = visible[0]!;
    return {
      status: 'resolved',
      companion: normalizeCompanionDescriptor(single)!,
      source: 'single_visible',
      title: single.title,
    };
  }

  // 5. Validate legacy modeState.canvasNoteId ONLY if it matches a live visible note and no competing focus exists.
  const cleanModeNoteId = typeof params.modeStateCanvasNoteId === 'string'
    ? params.modeStateCanvasNoteId.trim()
    : '';
  if (cleanModeNoteId) {
    const matchingNote = visible.find((entry) => entry.kind === 'note' && entry.id === cleanModeNoteId);
    if (matchingNote && visible.length === 1) {
      return {
        status: 'resolved',
        companion: normalizeCompanionDescriptor(matchingNote)!,
        source: 'mode_state',
        title: matchingNote.title,
      };
    }
  }

  // 6. Multiple visible companions with no focus/explicit winner -> surface titles for learner choice.
  const candidates = visible.map((entry) => ({
    kind: entry.kind,
    id: entry.id,
    title: entry.title?.trim() || entry.id,
    surfaceId: entry.surfaceId,
  }));
  if (cleanSession) {
    pendingDisambiguation = {
      sessionId: cleanSession,
      spaceId: normalizedSpace,
      candidates,
    };
    notifyListeners();
  }
  return {
    status: 'ambiguous',
    candidates,
  };
}

export function resetCompanionContextForTests(): void {
  workbenchProvider = null;
  classicProvider = null;
  activeChatScopeResolver = null;
  pendingDisambiguation = null;
  workbenchMindmapWindows.clear();
  explicitBySession.clear();
  focusedBySession.clear();
  sessionSpaceBindings.clear();
  lastGlobalFocused = null;
  focusSequence = 0;
  listeners.clear();
}
