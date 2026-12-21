import { describe, expect, it } from 'vitest';
import { createMindMapStore } from '../mindmapStore';
import type { MindMapNode } from '../../types';

const node = (id: string, children: MindMapNode[] = []): MindMapNode => ({ id, text: id, children });

function setup(selection: string[], viewRootId: string | null = null) {
  const store = createMindMapStore();
  const root = node('root', [
    node('a', [node('a1'), node('a2')]), node('b'), node('c'), node('d', [node('d1')]),
  ]);
  store.setState({ document: { ...store.getState().document, root }, selection, viewRootId });
  const s = store.getState();
  s.setTouchMultiSelectMode(true);
  s.setTouchMoveTargetPending(true);
  return store;
}

describe('touch selection destination', () => {
  it('moves a group in document order, carries descendants once and restores the exact selection', () => {
    const selection = ['c', 'a1', 'a'];
    const store = setup(selection);
    const s = store.getState();
    expect(s.moveTouchSelectionTo('d')).toBe(true);
    const children = store.getState().document.root.children;
    expect(children.map(n => n.id)).toEqual(['b', 'd']);
    expect(children[1].children.map(n => n.id)).toEqual(['d1', 'a', 'c']);
    expect(children[1].children[1].children.map(n => n.id)).toEqual(['a1', 'a2']);
    expect(store.getState()).toMatchObject({ touchMultiSelectMode: false, touchMoveTargetPending: false });
    expect(store.getState().history.past).toHaveLength(1);
    s.undo();
    expect(store.getState().document).toEqual(s.document);
    expect(store.getState().selection).toEqual(selection);
    s.redo();
    expect(store.getState().document.root.children).toEqual(children);
  });

  it('allows retargeting after an invalid tap, without partially moving or recording history', () => {
    const store = setup(['a', 'b']);
    const s = store.getState();
    for (const target of ['a1', 'b', 'missing']) {
      expect(s.moveTouchSelectionTo(target)).toBe(false);
      expect(store.getState()).toMatchObject({ touchMoveTargetPending: true, touchMoveTargetInvalid: true });
      expect(store.getState().document).toBe(s.document);
      expect(store.getState().history.past).toHaveLength(0);
    }
    expect(s.moveTouchSelectionTo('c')).toBe(true);
    expect(store.getState().touchMoveTargetInvalid).toBe(false);
  });

  it('limits moves to the focused subtree and ignores re-appending a suffix', () => {
    const store = setup(['a2', 'a'], 'a');
    expect(store.getState().selection).toEqual(['a2']);
    expect(store.getState().moveTouchSelectionTo('b')).toBe(false);
    expect(store.getState().moveTouchSelectionTo('a')).toBe(true);
    expect(store.getState().history.past).toHaveLength(0);
    expect(store.getState().touchMoveTargetPending).toBe(false);
  });

  it('does not apply a stale destination after a selection, view, or document change', () => {
    for (const change of ['selection', 'view', 'document']) {
      const store = setup(['b', 'c']);
      const s = store.getState();
      if (change === 'selection') s.setSelection(['a']);
      if (change === 'view') s.setCurrentView('outline');
      if (change === 'document') s.updateNode('a', { text: 'updated' });
      expect(store.getState().touchMoveTargetPending).toBe(false);
      expect(s.moveTouchSelectionTo('d')).toBe(false);
      expect(store.getState().document.root.children.map(n => n.id)).toEqual(['a', 'b', 'c', 'd']);
    }
  });
});
