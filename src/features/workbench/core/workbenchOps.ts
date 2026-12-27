import { shallow } from 'zustand/vanilla/shallow';
import { clampTilingRatio, tilingPairKey } from './tiling';
import type { DisplayMode, Frame, WorkbenchStoreState, WorkbenchWindow } from './types';

export type WindowId = string & { readonly __windowId: unique symbol };
export type SpaceId = string & { readonly __spaceId: unique symbol };

export function windowId(id: string): WindowId {
  // The separator belongs to the persisted left:right pair key.
  if (!id.trim() || id.includes(':') || Object.hasOwn(Object.prototype, id)) {
    throw new Error('Invalid window id');
  }
  return id as WindowId;
}

export function spaceId(id: string): SpaceId {
  if (!id.trim()) throw new Error('Invalid space id');
  return id as SpaceId;
}

/** Only layout slices participate in history. Payloads, live app state and animation phases stay outside it. */
export type WorkbenchLayout = Readonly<
  Pick<WorkbenchStoreState, 'windows' | 'focusStack' | 'tilingRatios'> & { spaceId: SpaceId }
>;

type Edit =
  | { kind: 'open'; id: WindowId; typeId: string; instanceKey?: string; title?: string;
      frame: Frame; at: number; maximized?: boolean; background?: boolean }
  | { kind: 'close'; id: WindowId }
  | { kind: 'focus'; id: WindowId; at: number }
  | { kind: 'minimize'; id: WindowId; minimized: boolean }
  | { kind: 'mode'; id: WindowId; mode: DisplayMode; revealPair?: boolean }
  | { kind: 'drop'; id: WindowId; frame: Frame }
  | { kind: 'split'; left: WindowId; right: WindowId; ratio: number };

export type WorkbenchOp = { spaceId: SpaceId } & (Edit | { kind: 'batch'; edits: readonly Edit[] });

// Inverses are process-local. Store immutable slice references, never a clone of the store.
// The postcondition prevents an old undo from erasing a newer layout or a rehydrated space.
const restore = Symbol('restore layout');
type Inverse = Readonly<{ kind: typeof restore; expected: WorkbenchLayout; previous: WorkbenchLayout }>;

function layoutOf({ spaceId, windows, focusStack, tilingRatios }: WorkbenchLayout): WorkbenchLayout {
  return { spaceId, windows, focusStack, tilingRatios };
}

/** setTitle replaces the window and its map but keeps all layout fields by reference. */
function checkCurrent(state: WorkbenchLayout, expected: WorkbenchLayout): string[] {
  if (state.spaceId !== expected.spaceId || state.focusStack !== expected.focusStack ||
      state.tilingRatios !== expected.tilingRatios) throw new Error('Stale workbench layout');
  if (state.windows === expected.windows) return [];

  const ids = Object.keys(state.windows);
  const changed = ids.filter(id => state.windows[id] !== expected.windows[id]);
  if (!changed.length || ids.length !== Object.keys(expected.windows).length ||
      changed.some(id => !shallow(state.windows[id], { ...expected.windows[id], title: state.windows[id].title }))) {
    throw new Error('Stale workbench layout');
  }
  return changed;
}

/** A batch may change an intermediate draft and still leave no edit to undo. */
function neutralBatch(before: WorkbenchLayout, after: WorkbenchLayout): boolean {
  if (!shallow(before.focusStack, after.focusStack) || !shallow(before.tilingRatios, after.tilingRatios)) {
    return false;
  }
  const ids = Object.keys(after.windows);
  return ids.length === Object.keys(before.windows).length && ids.every(id => {
    const a = before.windows[id];
    const b = after.windows[id];
    if (a === b) return true;
    if (!a) return false;
    const { frame, restoreFrame, preferredPlacement, ...rest } = a;
    const { frame: next, restoreFrame: restore, preferredPlacement: preferred, ...other } = b;
    return shallow(frame, next) && shallow(restoreFrame, restore) &&
      preferredPlacement === preferred && shallow(rest, other);
  });
}

function copyFrame({ x, y, w, h }: Frame): Frame {
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) throw new Error('Invalid window frame');
  return { x, y, w, h };
}

function place(win: WorkbenchWindow, edit: Extract<Edit, { kind: 'mode' | 'drop' }>): WorkbenchWindow {
  if (edit.kind === 'drop') {
    const frame = copyFrame(edit.frame);
    const old = win.frame;
    if (win.displayMode === 'floating' && !win.preferredPlacement &&
        old.x === frame.x && old.y === frame.y && old.w === frame.w && old.h === frame.h) return win;
    return { ...win, displayMode: 'floating', frame, restoreFrame: null, preferredPlacement: undefined };
  }
  if (edit.mode === win.displayMode) return win;
  if (edit.mode === 'floating') {
    return { ...win, displayMode: 'floating', frame: win.restoreFrame ?? win.frame, restoreFrame: null };
  }
  return {
    ...win, displayMode: edit.mode,
    restoreFrame: win.displayMode === 'floating' ? win.frame : win.restoreFrame,
  };
}

/**
 * Apply a complete gesture or command in one draft. The caller resolves app policy,
 * initial geometry, ids and timestamps before submitting an edit. Preview stays in the DOM.
 */
function editLayout(state: WorkbenchLayout, op: WorkbenchOp): WorkbenchLayout {
  if (state.spaceId !== op.spaceId) throw new Error('Wrong workbench space');
  let windows = state.windows;
  let tilingRatios = state.tilingRatios;
  let focusStack = state.focusStack;

  function setWindow(id: WindowId, win: WorkbenchWindow | null) {
    if (windows === state.windows) windows = { ...windows };
    if (win) windows[id] = win;
    else delete windows[id];
  }

  // Presets also store unkeyed divider ratios. Only valid window pairs survive a topology change.
  function pruneRatios() {
    for (const key of Object.keys(tilingRatios)) {
      const [left, right, extra] = key.split(':');
      if (left && right && extra === undefined &&
          windows[left]?.displayMode === 'tiled-left' && windows[right]?.displayMode === 'tiled-right') continue;
      if (tilingRatios === state.tilingRatios) tilingRatios = { ...tilingRatios };
      delete tilingRatios[key];
    }
  }

  function topTile(mode: DisplayMode) {
    for (let i = focusStack.length - 1; i >= 0; i--) {
      if (windows[focusStack[i]].displayMode === mode) return focusStack[i];
    }
    return undefined;
  }

  function raise(win: WorkbenchWindow, at: number) {
    if (!Number.isFinite(at)) throw new Error('Invalid focus time');
    const zIndex = Object.values(windows).reduce((z, w) => Math.max(z, w.zIndex), 10) + 1;
    setWindow(windowId(win.id), { ...win, minimized: false, lastFocusedAt: at, zIndex });
    if (zIndex >= 2000) {
      Object.values(windows).sort((a, b) => a.zIndex - b.zIndex).forEach((w, i) => {
        setWindow(windowId(w.id), { ...w, zIndex: 10 + i });
      });
    }
    focusStack = [...focusStack.filter(id => id !== win.id), win.id];
  }

  for (const edit of op.kind === 'batch' ? op.edits : [op]) {
    // A prebuilt, scoped command can also be passed as an element of a batch.
    if ('spaceId' in edit && edit.spaceId !== state.spaceId) throw new Error('Wrong workbench space');
    if (edit.kind === 'split') {
      if (!Number.isFinite(edit.ratio) ||
          topTile('tiled-left') !== windowId(edit.left) || topTile('tiled-right') !== windowId(edit.right)) {
        throw new Error('Invalid tiling split');
      }
      const key = tilingPairKey(edit.left, edit.right);
      const ratio = clampTilingRatio(edit.ratio);
      if (tilingRatios[key] === ratio) continue;
      if (tilingRatios === state.tilingRatios) tilingRatios = { ...tilingRatios };
      tilingRatios[key] = ratio;
      continue;
    }
    const id = windowId(edit.id);
    const win = windows[id];
    if (edit.kind === 'open') {
      if (win || !edit.typeId.trim()) throw new Error('Invalid window open');
      const previous = edit.background && focusStack.at(-1);
      raise({
        id, typeId: edit.typeId, instanceKey: edit.instanceKey ?? null, title: edit.title ?? '',
        frame: copyFrame(edit.frame), restoreFrame: null, displayMode: edit.maximized ? 'maximized' : 'floating',
        minimized: false, zIndex: 0, createdAt: edit.at, lastFocusedAt: edit.at,
      }, edit.at);
      if (previous) raise(windows[previous], edit.at + 1);
      continue;
    }
    if (!win) throw new Error('Unknown workbench window');
    switch (edit.kind) {
      case 'close':
        setWindow(id, null);
        if (!win.minimized) focusStack = focusStack.filter(key => key !== id);
        pruneRatios();
        break;
      case 'focus':
        if (win.minimized || focusStack.at(-1) !== id) raise(win, edit.at);
        break;
      case 'minimize':
        if (win.minimized === edit.minimized) break;
        setWindow(id, { ...win, minimized: edit.minimized });
        focusStack = edit.minimized
          ? focusStack.filter(key => key !== id)
          : [...focusStack, id].sort((a, b) => windows[a].zIndex - windows[b].zIndex);
        break;
      case 'mode':
      case 'drop': {
        const next = place(win, edit);
        if (next === win) break;
        setWindow(id, next);
        if (win.displayMode !== next.displayMode) pruneRatios();
        if (edit.kind !== 'mode' || !edit.revealPair || focusStack.at(-1) !== id) break;
        if (edit.mode !== 'tiled-left' && edit.mode !== 'tiled-right') break;
        const peer = topTile(edit.mode === 'tiled-left' ? 'tiled-right' : 'tiled-left');
        if (!peer || peer === focusStack.at(-2)) break;

        // Reveal the partner immediately behind the dropped tile without changing focus timestamps.
        const before = focusStack;
        const start = before.indexOf(peer);
        focusStack = [...before];
        focusStack.splice(start, 1);
        focusStack.splice(-1, 0, peer);
        const slots = before.map(key => windows[key].zIndex);
        for (let i = start; i < before.length - 1; i++) {
          const key = windowId(focusStack[i]);
          setWindow(key, { ...windows[key], zIndex: slots[i] });
        }
        break;
      }
      default:
        throw new Error('Unknown workbench edit');
    }
  }

  if (windows === state.windows && tilingRatios === state.tilingRatios) return state;
  const next = { spaceId: state.spaceId, windows, focusStack, tilingRatios };
  return op.kind === 'batch' && neutralBatch(state, next) ? state : next;
}

export function applyWorkbenchOp(
  state: WorkbenchLayout, op: WorkbenchOp | Inverse,
): { next: WorkbenchLayout; inverse: Inverse } {
  let next: WorkbenchLayout;
  if (op.kind === restore) {
    const renamed = checkCurrent(state, op.expected);
    next = op.previous;
    for (const id of renamed) {
      const current = state.windows[id];
      const previous = next.windows[id];
      if (!previous || previous.title === current.title || previous.createdAt !== current.createdAt ||
          previous.typeId !== current.typeId || previous.instanceKey !== current.instanceKey) continue;
      if (next === op.previous) next = { ...next, windows: { ...next.windows } };
      next.windows[id] = { ...previous, title: current.title };
    }
  } else {
    next = editLayout(state, op);
  }
  return { next, inverse: { kind: restore, expected: layoutOf(next), previous: layoutOf(state) } };
}

type Source = 'user' | { sessionId: string; token: string };
type Entry = { source: Source; inverse: Inverse };

/** One synchronous layout history per space. Agent authorization stays with the action runtime. */
export class Sequencer {
  private readonly past: Entry[] = [];
  private readonly future: Entry[] = [];

  constructor(private readonly space: SpaceId, private readonly limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid history limit');
  }

  commit(state: WorkbenchLayout, op: WorkbenchOp, source: Source = 'user'): WorkbenchLayout {
    if (state.spaceId !== this.space) throw new Error('Wrong workbench space');
    if (source !== 'user') {
      if (!source.sessionId.trim() || !source.token.trim()) throw new Error('Missing agent undo identity');
      const reused = (entry: Entry) => entry.source !== 'user' &&
        entry.source.sessionId === source.sessionId && entry.source.token === source.token;
      if (this.past.some(reused) || this.future.some(reused)) throw new Error('Duplicate agent undo token');
    }
    const latest = this.past.at(-1) ?? this.future.at(-1);
    if (latest) checkCurrent(state, latest.inverse.expected);
    const { next, inverse } = applyWorkbenchOp(state, op);
    if (next === state) return state;
    const owner = source === 'user' ? source : { sessionId: source.sessionId, token: source.token };
    this.past.push({ source: owner, inverse });
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
    return next;
  }

  undo(state: WorkbenchLayout, source: Source = 'user'): WorkbenchLayout {
    return this.replay(state, source, this.past, this.future);
  }

  redo(state: WorkbenchLayout, source: Source = 'user'): WorkbenchLayout {
    return this.replay(state, source, this.future, this.past);
  }

  private replay(state: WorkbenchLayout, source: Source, from: Entry[], to: Entry[]): WorkbenchLayout {
    if (state.spaceId !== this.space) throw new Error('Wrong workbench space');
    const entry = from.at(-1);
    if (!entry) return state;
    const owner = entry.source;
    if (source !== 'user' && (owner === 'user' ||
        owner.sessionId !== source.sessionId || owner.token !== source.token)) {
      throw new Error('Agent undo does not match the latest layout edit');
    }
    const { next, inverse } = applyWorkbenchOp(state, entry.inverse);
    from.pop();
    to.push({ source: owner, inverse });
    return next;
  }
}
