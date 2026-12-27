import { shallow } from 'zustand/vanilla/shallow';
import { clampTilingRatio, pruneTilingRatios, tilingPairKey } from './tiling';
import type { DisplayMode, Frame, WorkbenchStoreState, WorkbenchWindow } from './types';

export const WINDOW_Z_BASE = 10;
export const WINDOW_Z_COMPACT_THRESHOLD = 2000;

export type WindowId = string & { readonly __windowId: unique symbol };
export type SpaceId = string & { readonly __spaceId: unique symbol };

export function isWindowZIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= WINDOW_Z_BASE && value < WINDOW_Z_COMPACT_THRESHOLD;
}

export function isWindowId(id: unknown): id is WindowId {
  // The separator belongs to the persisted left:right pair key.
  return typeof id === 'string' && !!id.trim() && !id.includes(':') && !Object.hasOwn(Object.prototype, id);
}

export function windowId(id: string): WindowId {
  if (!isWindowId(id)) throw new Error('Invalid window id');
  return id;
}

export function spaceId(id: string): SpaceId {
  if (!id.trim()) throw new Error('Invalid space id');
  return id as SpaceId;
}

/** Only layout slices participate in history. Payloads, live app state and animation phases stay outside it. */
export type WorkbenchLayout = Readonly<
  Pick<WorkbenchStoreState, 'windows' | 'focusStack' | 'tilingRatios'> & { spaceId: SpaceId }
>;

export type WorkbenchEdit =
  | { kind: 'open'; id: WindowId; typeId: string; instanceKey?: string; title?: string;
      frame: Frame; at: number; maximized?: boolean; background?: boolean }
  | { kind: 'close'; id: WindowId }
  | { kind: 'focus'; id: WindowId; at: number; background?: boolean }
  | { kind: 'minimize'; id: WindowId; minimized: boolean }
  | { kind: 'mode'; id: WindowId; mode: DisplayMode; revealPair?: boolean }
  | { kind: 'drop'; id: WindowId; frame: Frame }
  | { kind: 'move'; id: WindowId; frame: Frame }
  | { kind: 'presetRatio'; key: string; ratio: number }
  | { kind: 'split'; left: WindowId; right: WindowId; ratio: number };

export type WorkbenchOp = { spaceId: SpaceId } & (WorkbenchEdit | { kind: 'batch'; edits: readonly WorkbenchEdit[] });

// Inverses are process-local. Store immutable slice references, never a clone of the store.
// The postcondition prevents an old undo from erasing a newer layout or a rehydrated space.
const restore = Symbol('restore layout');
type Inverse = Readonly<{ kind: typeof restore; expected: WorkbenchLayout; previous: WorkbenchLayout }>;

function layoutOf({ spaceId, windows, focusStack, tilingRatios }: WorkbenchLayout): WorkbenchLayout {
  return { spaceId, windows, focusStack, tilingRatios };
}

export class StaleLayoutError extends Error {}

/** A title change replaces its window but preserves all layout references.
 * Return null for a stale layout and an empty list for an exact match. */
function renamedWindows(state: WorkbenchLayout, expected: WorkbenchLayout): string[] | null {
  if (state.spaceId !== expected.spaceId || state.focusStack !== expected.focusStack ||
      state.tilingRatios !== expected.tilingRatios) return null;
  if (state.windows === expected.windows) return [];

  const ids = Object.keys(state.windows);
  const changed = ids.filter(id => state.windows[id] !== expected.windows[id]);
  if (!changed.length || ids.length !== Object.keys(expected.windows).length ||
      changed.some(id => !shallow(state.windows[id], { ...expected.windows[id], title: state.windows[id].title }))) {
    return null;
  }
  return changed;
}

export function matchesLayout(state: WorkbenchLayout, expected: WorkbenchLayout): boolean {
  return renamedWindows(state, expected) !== null;
}

function preserveTitles(previous: WorkbenchLayout, current: WorkbenchLayout, ids: string[]): WorkbenchLayout {
  let next = previous;
  for (const id of ids) {
    const live = current.windows[id];
    const old = previous.windows[id];
    if (!old || old.title === live.title || old.createdAt !== live.createdAt ||
        old.typeId !== live.typeId || old.instanceKey !== live.instanceKey) continue;
    if (next === previous) next = { ...previous, windows: { ...previous.windows } };
    next.windows[id] = { ...old, title: live.title };
  }
  return next;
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

function place(win: WorkbenchWindow, edit: Extract<WorkbenchEdit, { kind: 'mode' | 'drop' | 'move' }>): WorkbenchWindow {
  if (edit.kind === 'drop' || edit.kind === 'move') {
    const frame = copyFrame(edit.frame);
    const old = win.frame;
    if ((edit.kind === 'move' || win.displayMode === 'floating') && !win.preferredPlacement &&
        old.x === frame.x && old.y === frame.y && old.w === frame.w && old.h === frame.h) return win;
    if (edit.kind === 'move') return { ...win, frame, preferredPlacement: undefined };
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

  function topTile(mode: DisplayMode) {
    for (let i = focusStack.length - 1; i >= 0; i--) {
      if (windows[focusStack[i]].displayMode === mode) return focusStack[i];
    }
    return undefined;
  }

  function raise(win: WorkbenchWindow, at: number, background = false) {
    const previous = background && focusStack.at(-1);
    if (!Number.isFinite(at)) throw new Error('Invalid focus time');
    const zIndex = Object.values(windows).reduce((z, w) => Math.max(z, w.zIndex), WINDOW_Z_BASE) + 1;
    setWindow(windowId(win.id), { ...win, minimized: false, lastFocusedAt: at, zIndex });
    if (zIndex >= WINDOW_Z_COMPACT_THRESHOLD) {
      Object.values(windows).sort((a, b) => a.zIndex - b.zIndex).forEach((w, i) => {
        setWindow(windowId(w.id), { ...w, zIndex: WINDOW_Z_BASE + i });
      });
    }
    focusStack = [...focusStack.filter(id => id !== win.id), win.id];
    if (previous) raise(windows[previous], at + 1);
  }

  for (const edit of op.kind === 'batch' ? op.edits : [op]) {
    // A prebuilt, scoped command can also be passed as an element of a batch.
    if ('spaceId' in edit && edit.spaceId !== state.spaceId) throw new Error('Wrong workbench space');
    if (edit.kind === 'split' || edit.kind === 'presetRatio') {
      if (!Number.isFinite(edit.ratio)) throw new Error('Invalid tiling split');
      if (edit.kind === 'split' &&
          (topTile('tiled-left') !== windowId(edit.left) || topTile('tiled-right') !== windowId(edit.right))) {
        throw new Error('Invalid tiling split');
      }
      const key = edit.kind === 'split' ? tilingPairKey(edit.left, edit.right) : edit.key;
      if (!key || Object.hasOwn(Object.prototype, key)) throw new Error('Invalid tiling key');
      const ratio = edit.kind === 'split' ? clampTilingRatio(edit.ratio) : edit.ratio;
      if (tilingRatios[key] === ratio) continue;
      if (tilingRatios === state.tilingRatios) tilingRatios = { ...tilingRatios };
      tilingRatios[key] = ratio;
      continue;
    }
    const id = windowId(edit.id);
    const win = windows[id];
    if (edit.kind === 'open') {
      if (win || !edit.typeId.trim()) throw new Error('Invalid window open');
      raise({
        id, typeId: edit.typeId, instanceKey: edit.instanceKey ?? null, title: edit.title ?? '',
        frame: copyFrame(edit.frame), restoreFrame: null, displayMode: edit.maximized ? 'maximized' : 'floating',
        minimized: false, zIndex: 0, createdAt: edit.at, lastFocusedAt: edit.at,
      }, edit.at, edit.background);
      continue;
    }
    if (!win) throw new Error('Unknown workbench window');
    switch (edit.kind) {
      case 'close':
        setWindow(id, null);
        if (!win.minimized) focusStack = focusStack.filter(key => key !== id);
        tilingRatios = pruneTilingRatios(tilingRatios, windows);
        break;
      case 'focus':
        if (win.minimized || focusStack.at(-1) !== id) raise(win, edit.at, edit.background);
        break;
      case 'minimize':
        if (win.minimized === edit.minimized) break;
        setWindow(id, { ...win, minimized: edit.minimized });
        focusStack = edit.minimized
          ? focusStack.filter(key => key !== id)
          : [...focusStack, id].sort((a, b) => windows[a].zIndex - windows[b].zIndex);
        break;
      case 'mode':
      case 'move':
      case 'drop': {
        const next = place(win, edit);
        if (next === win) break;
        setWindow(id, next);
        if (win.displayMode !== next.displayMode) tilingRatios = pruneTilingRatios(tilingRatios, windows);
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
    const renamed = renamedWindows(state, op.expected);
    if (!renamed) throw new StaleLayoutError('Stale workbench layout');
    next = preserveTitles(op.previous, state, renamed);
  } else {
    next = editLayout(state, op);
  }
  return { next, inverse: { kind: restore, expected: layoutOf(next), previous: layoutOf(state) } };
}

export type LayoutOwner = { sessionId: string; token: string };
export type LayoutStep = { before: WorkbenchLayout['windows']; after: WorkbenchLayout['windows'] };
type Source = 'user' | LayoutOwner;
type Entry = { source: Source; inverse: Inverse };
type Publication = Readonly<{ before: WorkbenchLayout; next: WorkbenchLayout; launchId?: WindowId }>;

/** One synchronous layout history per space. Agent authorization stays with the action runtime. */
export class Sequencer {
  private readonly past: Entry[] = [];
  private readonly future: Entry[] = [];
  private pending?: { value?: Publication };

  constructor(private readonly space: SpaceId, private readonly limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid history limit');
  }

  private ownsToken(source: LayoutOwner): boolean {
    const matches = (entry: Entry) => entry.source !== 'user' &&
      entry.source.sessionId === source.sessionId && entry.source.token === source.token;
    return this.past.some(matches) || this.future.some(matches);
  }

  commit(state: WorkbenchLayout, op: WorkbenchOp, source: Source = 'user'): WorkbenchLayout {
    if (state.spaceId !== this.space) throw new Error('Wrong workbench space');
    if (source !== 'user') {
      if (!source.sessionId.trim() || !source.token.trim()) throw new Error('Missing agent undo identity');
      if (this.ownsToken(source)) throw new Error('Duplicate agent undo token');
    }
    const latest = this.past.at(-1) ?? this.future.at(-1);
    if (latest && !matchesLayout(state, latest.inverse.expected)) throw new StaleLayoutError('Stale workbench layout');
    const { next, inverse } = applyWorkbenchOp(state, op);
    if (next === state) return state;
    const owner = source === 'user' ? source : { sessionId: source.sessionId, token: source.token };
    this.past.push({ source: owner, inverse });
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
    this.publish(inverse, op.kind === 'open' || op.kind === 'focus' ? op.id : undefined);
    return next;
  }

  /** A read-only, single-publication cursor. Listeners may replace the whole
   * history before the command returns, or synchronously publish another edit. */
  capturePublication(before: WorkbenchLayout): () => Publication | undefined {
    const slot = this.pending ??= {};
    return () => {
      const update = slot.value;
      return update && update.before.windows === before.windows && matchesLayout(update.before, before)
        ? update : undefined;
    };
  }

  private publish(inverse: Inverse, launchId?: WindowId) {
    if (this.pending) {
      this.pending.value = { before: inverse.previous, next: inverse.expected, launchId };
      this.pending = undefined;
    }
  }

  /** Only consecutive synchronous edits can be owned by the same action receipt.
   * A concurrent user edit, another batch or a hydration invalidates the claim. */
  bindAgent(state: WorkbenchLayout, steps: readonly LayoutStep[], source: LayoutOwner): boolean {
    if (!steps.length || !source.sessionId.trim() || !source.token.trim() ||
        state.spaceId !== this.space || this.ownsToken(source)) return false;
    const entries = this.past.slice(-steps.length);
    const last = entries.at(-1);
    if (!last || entries.length !== steps.length || steps.some(({ before, after }, i) => {
      const { source, inverse } = entries[i];
      return before === after || source !== 'user' || inverse.previous.windows !== before || inverse.expected.windows !== after;
    })) return false;
    if (!matchesLayout(state, last.inverse.expected)) return false;
    // Titles edited between actions are already in the last post-state. Carry
    // them back to the start of the group before collapsing the intermediate edits.
    const start = entries[0].inverse.previous;
    const previous = entries.length === 1 ? start : preserveTitles(start, state, Object.keys(state.windows));
    const inverse = { ...last.inverse, previous };
    this.past.splice(-steps.length, steps.length, { inverse, source: { ...source } });
    return true;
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
      throw new StaleLayoutError('Agent undo does not match the latest layout edit');
    }
    const { next, inverse } = applyWorkbenchOp(state, entry.inverse);
    from.pop();
    to.push({ source: owner, inverse });
    this.publish(inverse);
    return next;
  }
}
