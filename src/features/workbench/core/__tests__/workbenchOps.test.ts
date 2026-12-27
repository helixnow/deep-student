import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import { resetWindowStoreForTests, useWindowStore } from '../windowStore';
import {
  applyWorkbenchOp, Sequencer, spaceId, windowId,
  type SpaceId, type WindowId, type WorkbenchLayout, type WorkbenchOp,
} from '../workbenchOps';

const space = spaceId('library');
const otherSpace = spaceId('algebra');
const left = windowId('reader');
const right = windowId('notes');
const frame = { x: 18, y: 24, w: 500, h: 400 };
const target = { ...frame, x: 42, y: 61 };

const store = useWindowStore.getState;

function current(): WorkbenchLayout {
  const { windows, focusStack, tilingRatios } = store();
  return { spaceId: space, windows, focusStack, tilingRatios };
}

afterEach(() => resetWindowStoreForTests());

function empty(): WorkbenchLayout {
  return { spaceId: space, windows: {}, focusStack: [], tilingRatios: {} };
}

function open(id: WindowId, at: number): WorkbenchOp {
  return { kind: 'open', spaceId: space, id, typeId: 'document', frame, at };
}

const split: WorkbenchOp = { kind: 'split', spaceId: space, left, right, ratio: 0.63 };
const drop: WorkbenchOp = { kind: 'drop', spaceId: space, id: left, frame: target };

function tiled(): WorkbenchLayout {
  const first = applyWorkbenchOp(empty(), open(left, 100)).next;
  const both = applyWorkbenchOp(first, open(right, 101)).next;
  const placed = applyWorkbenchOp(both, {
    spaceId: space, kind: 'batch', edits: [
      { kind: 'mode', id: left, mode: 'tiled-left' },
      { kind: 'mode', id: right, mode: 'tiled-right' },
    ],
  }).next;
  return applyWorkbenchOp(placed, split).next;
}

function roundTrip(state: WorkbenchLayout, op: WorkbenchOp) {
  const before = structuredClone(state);
  const { next, inverse } = applyWorkbenchOp(state, op);
  expect(state).toStrictEqual(before);
  const undo = applyWorkbenchOp(next, inverse);
  expect(undo.next).toStrictEqual(before);
  expect(applyWorkbenchOp(undo.next, undo.inverse).next).toStrictEqual(next);
  return next;
}

describe('applyWorkbenchOp', () => {
  it('keeps window ids distinct from spaces and protects the persisted pair key', () => {
    expectTypeOf<WindowId>().not.toExtend<SpaceId>();
    expectTypeOf<SpaceId>().not.toExtend<WindowId>();
    for (const id of ['', ' ', 'a:b', '__proto__', 'constructor']) expect(() => windowId(id)).toThrow();
    expect(() => spaceId('  ')).toThrow();
    expect(() => applyWorkbenchOp(empty(), { ...open(left, 1), spaceId: otherSpace })).toThrow(/space/);
    const foreign = { ...drop, spaceId: otherSpace };
    expect(() => applyWorkbenchOp(tiled(), { kind: 'batch', spaceId: space, edits: [foreign] }))
      .toThrow(/space/);
  });

  it('reverses an explicit replacement with the same id and creation timestamp', () => {
    const original = applyWorkbenchOp(empty(), open(left, 100)).next;
    const replaced = roundTrip(original, {
      kind: 'batch', spaceId: space, edits: [
        { kind: 'close', id: left },
        { kind: 'open', id: left, typeId: 'document', frame, at: 100, title: 'Replacement' },
      ],
    });
    expect(replaced.windows[left].title).toBe('Replacement');
  });

  it('matches live layout transitions including pair reveal, a tear-out and closing', () => {
    const a = windowId(store().openWindow({ typeId: 'document' }));
    const b = windowId(store().openWindow({ typeId: 'notes' }));
    const c = windowId(store().openWindow({ typeId: 'chat' }));
    const before = current();
    const placed = roundTrip(before, {
      spaceId: space, kind: 'batch', edits: [
        { kind: 'mode', id: a, mode: 'tiled-left' },
        { kind: 'mode', id: c, mode: 'tiled-right', revealPair: true },
        { kind: 'split', left: a, right: c, ratio: 0.4 },
      ],
    });
    store().setDisplayMode(a, 'tiled-left');
    store().setDisplayMode(c, 'tiled-right', { revealPair: true });
    store().setTilingRatio(a + ':' + c, 0.4);
    expect(placed).toStrictEqual(current());
    expect(placed.focusStack).toEqual([b, a, c]);
    const tornOut = roundTrip(placed, { ...drop, id: c });
    store().commitFloatingFrame!(c, target);
    expect(tornOut).toStrictEqual(current());
    const closed = roundTrip(tornOut, { kind: 'close', spaceId: space, id: b });
    store().closeWindow(b);
    expect(closed).toStrictEqual(current());
  });

  it.each(['close', 'mode', 'drop'] as const)('clears obsolete dual reader ratios on %s', kind => {
    const top = windowId(store().openWindow({ typeId: 'file-preview', instanceKey: 'first' }));
    const bottom = windowId(store().openWindow({ typeId: 'file-preview', instanceKey: 'second' }));
    const hub = windowId(store().openWindow({ typeId: 'notes' }));
    store().batchSetDisplayModes!([
      { id: top, mode: 'tiled-tl' }, { id: bottom, mode: 'tiled-bl' }, { id: hub, mode: 'tiled-right' },
    ]);
    store().setTilingRatio('v', 0.6);
    store().setTilingRatio('h-left', 0.4);
    const before = current();
    const id = kind === 'close' ? hub : top;
    const op: WorkbenchOp = kind === 'mode' ? { kind, spaceId: space, id, mode: 'maximized' }
      : kind === 'drop' ? { ...drop, id } : { kind, spaceId: space, id };
    if (kind === 'close') store().closeWindow(id);
    else if (kind === 'mode') store().setDisplayMode(id, 'maximized');
    else store().commitFloatingFrame!(id, target);
    expect(current().tilingRatios).toEqual({});
    expect(roundTrip(before, op)).toStrictEqual(current());
  });

  it('keeps a managed restore frame until an explicit drop replaces the preferred placement', () => {
    const state = tiled();
    const maximized = roundTrip(state, { kind: 'mode', spaceId: space, id: left, mode: 'maximized' });
    expect(maximized.tilingRatios).toEqual({});
    expect(maximized.windows[left].restoreFrame).toEqual(frame);
    const restored = roundTrip(maximized, { kind: 'mode', spaceId: space, id: left, mode: 'floating' });
    expect(restored.windows[left]).toMatchObject({ restoreFrame: null, frame });
    state.windows[left].preferredPlacement = { frame, desktop: { w: 1440, h: 900 } };
    const moved = roundTrip(state, drop);
    expect(moved.windows[left].preferredPlacement).toBeUndefined();
    expect(moved.windows[left].frame).toEqual(target);
    expect(moved.windows[right]).toBe(state.windows[right]);
    expect(moved.focusStack).toBe(state.focusStack);
    expect(roundTrip(moved, drop)).toBe(moved);
  });

  it('preserves the foreground on a background open and restores minimized windows in z order', () => {
    const first = roundTrip(empty(), open(left, 10));
    const state = roundTrip(first, {
      kind: 'open', spaceId: space, id: right, typeId: 'notes', at: 20, background: true, frame,
    });
    expect(state.focusStack).toEqual([right, left]);
    expect(state.windows[left].lastFocusedAt).toBe(21);
    const hidden = roundTrip(state, { kind: 'minimize', spaceId: space, id: right, minimized: true });
    expect(hidden.focusStack).toEqual([left]);
    const shown = roundTrip(hidden, { kind: 'minimize', spaceId: space, id: right, minimized: false });
    expect(shown.focusStack).toEqual([right, left]);
    const focused = roundTrip(hidden, { kind: 'focus', spaceId: space, id: right, at: 30 });
    expect(focused.focusStack).toEqual([left, right]);
    expect(focused.windows[right]).toMatchObject({ minimized: false, lastFocusedAt: 30 });
  });

  it('compacts high z indices deterministically and includes minimized windows', () => {
    const state = tiled();
    state.windows[right].zIndex = 1999;
    const hidden = roundTrip(state, { kind: 'minimize', spaceId: space, id: right, minimized: true });
    const op = open(windowId('book'), 500);
    const opened = roundTrip(hidden, op);
    expect(opened.focusStack).toEqual([left, 'book']);
    expect([opened.windows[left].zIndex, opened.windows[right].zIndex, opened.windows.book.zIndex])
      .toEqual([10, 11, 12]);
    expect(applyWorkbenchOp(hidden, op).next).toStrictEqual(opened);
  });

  it('limits ratios to the live pair and retains dormant pairs across minimization', () => {
    const state = tiled();
    const clamped = roundTrip(state, { ...split, ratio: 9 });
    expect(clamped.windows).toBe(state.windows);
    expect(clamped.tilingRatios).toEqual({ 'reader:notes': 0.8 });
    const hidden = roundTrip(state, { kind: 'minimize', spaceId: space, id: right, minimized: true });
    expect(hidden.tilingRatios).toBe(state.tilingRatios);
    expect(() => applyWorkbenchOp(hidden, split)).toThrow(/split/);
    expect(roundTrip(hidden, { kind: 'close', spaceId: space, id: right }).tilingRatios).toEqual({});
    expect(() => applyWorkbenchOp(state, { ...split, ratio: Infinity })).toThrow(/split/);
  });

  it('isolates caller-owned geometry and rejects invalid edits without publishing a partial draft', () => {
    const state = tiled();
    const original = structuredClone(state);
    const pointer = { ...target };
    const moved = roundTrip(state, { ...drop, frame: pointer });
    pointer.x = -700;
    expect(moved.windows[left].frame).toEqual(target);
    expect(() => applyWorkbenchOp(state, open(left, 5))).toThrow();
    expect(() => applyWorkbenchOp(state, { ...drop, frame: { ...target, x: NaN } })).toThrow();
    expect(() => applyWorkbenchOp(state, {
      kind: 'batch', spaceId: space, edits: [
        { kind: 'close', id: right },
        { kind: 'drop', id: left, frame: { ...target, w: 0 } },
      ],
    })).toThrow(/frame/);
    expect(state).toStrictEqual(original);
  });
});

describe('Sequencer', () => {
  const agent = { sessionId: 'session', token: 'resize' };

  it('keeps both history branches when a batch has no net layout change', () => {
    const history = new Sequencer(space, 1);
    const id = windowId(store().openWindow({ typeId: 'notes' }));
    const start = current();
    const moved = history.commit(start, { ...drop, id }, agent);
    const neutral: WorkbenchOp = {
      kind: 'batch', spaceId: space, edits: [
        { kind: 'minimize', id, minimized: true },
        { kind: 'minimize', id, minimized: false },
      ],
    };
    expect(history.commit(moved, neutral)).toBe(moved);
    const restored = history.undo(moved);
    expect(restored).toStrictEqual(start);
    expect(history.commit(restored, neutral)).toBe(restored);
    expect(history.redo(restored, agent)).toStrictEqual(moved);
  });

  it('keeps the current revision when a batch returns to the original geometry and ratio', () => {
    const initial = tiled();
    const result = roundTrip(initial, {
      kind: 'batch', spaceId: space, edits: [
        { ...split, ratio: 0.72 }, split, drop,
        { ...drop, frame: { ...frame } },
        { kind: 'mode', id: left, mode: 'tiled-left' }, split,
      ],
    });
    expect(result).toBe(initial);
  });

  it('preserves live window titles across undo and redo while rejecting external moves', () => {
    const id = windowId(store().openWindow({ typeId: 'notes', title: 'Draft' }));
    const start = current();
    const history = new Sequencer(space);
    const moved = history.commit(start, { ...drop, id }, agent);
    useWindowStore.setState({ windows: moved.windows });
    store().setTitle(id, 'Renamed');
    const hidden = history.commit(current(), { spaceId: space, kind: 'minimize', id, minimized: true });
    const restored = history.undo(history.undo(hidden), agent);
    expect(restored.windows[id]).toEqual({ ...start.windows[id], title: 'Renamed' });
    const redone = history.redo(restored, agent);
    expect(redone.windows[id]).toEqual({ ...moved.windows[id], title: 'Renamed' });
    useWindowStore.setState({ windows: redone.windows });
    store().setTitle(id, 'Changed again');
    store().moveWindow(id, { ...target, x: target.x + 1 });
    expect(() => history.undo(current())).toThrow(/Stale/);
  });

  it('orders user and agent edits together and prevents a token from undoing another edit', () => {
    const history = new Sequencer(space);
    const before = tiled();
    const resized = history.commit(before, { ...split, ratio: 0.42 }, agent);
    expect(() => history.commit(resized, drop, agent)).toThrow(/Duplicate/);
    const moved = history.commit(resized, drop);
    expect(() => history.undo(moved, agent)).toThrow();
    const undoMove = history.undo(moved);
    expect(undoMove).toStrictEqual(resized);
    expect(() => history.undo(undoMove, { ...agent, token: 'wrong' })).toThrow();
    expect(() => history.undo(undoMove, { ...agent, sessionId: 'other' })).toThrow();
    const undoSplit = history.undo(undoMove, agent);
    expect(() => history.commit(undoSplit, drop, agent)).toThrow(/Duplicate/);
    expect(undoSplit).toStrictEqual(before);
    expect(history.redo(history.redo(undoSplit, agent))).toStrictEqual(moved);
  });

  it('rejects stale revisions and failed batches without consuming undo or redo', () => {
    const before = tiled();
    const history = new Sequencer(space);
    const moved = history.commit(before, drop, agent);
    expect(() => history.undo({ ...moved, spaceId: otherSpace })).toThrow(/space/);
    expect(() => history.undo({ ...moved, windows: { ...moved.windows } })).toThrow(/Stale/);
    expect(() => history.commit(before, drop)).toThrow(/Stale/);
    const undone = history.undo(moved);
    expect(() => history.commit(undone, {
      spaceId: space, kind: 'batch', edits: [
        { kind: 'close', id: left }, { kind: 'focus', id: left, at: 200 },
      ],
    })).toThrow(/Unknown/);
    expect(history.commit(undone, split)).toBe(undone);
    expect(history.redo(undone)).toStrictEqual(moved);
  });

  it('bounds history, groups one batch as one edit and discards redo after a new commit', () => {
    const history = new Sequencer(space, 1);
    const first = history.commit(empty(), open(left, 1));
    const both = history.commit(first, open(right, 2));
    const back = history.undo(both);
    expect(history.undo(back)).toBe(back);
    const placed = history.commit(back, {
      spaceId: space, kind: 'batch', edits: [
        { kind: 'drop', id: left, frame: target },
        { kind: 'mode', id: left, mode: 'maximized' },
      ],
    });
    expect(history.redo(placed)).toBe(placed);
    expect(history.undo(placed)).toStrictEqual(first);
  });
});
