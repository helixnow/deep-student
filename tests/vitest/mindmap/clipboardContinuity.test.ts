import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMindMapStore, type MindMapStoreApi } from '@/features/mindmap/store/mindmapStore';
import type { MindMapDocument } from '@/features/mindmap/types';

function makeDocument(): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root', text: '光合作用', children: [
        { id: 'reaction', text: '光反应', children: [
          { id: 'energy', text: 'ATP', isFlashcard: true, children: [] },
          { id: 'carrier', text: 'NADPH', children: [] },
        ] },
        { id: 'factors', text: '影响因素', collapsed: true, children: [
          { id: 'light', text: '光照', children: [] },
        ] },
      ],
    },
    associations: [
      { id: 'internal', source: 'energy', target: 'carrier' },
      { id: 'cross', source: 'light', target: 'energy' },
    ],
    summaries: [
      { id: 'summary', parentId: 'reaction', startChildId: 'energy', endChildId: 'carrier', label: '产物' },
    ],
    meta: { createdAt: '2026-12-19T00:00:00Z' },
  };
}

describe('mindmap clipboard continuity', () => {
  let store: MindMapStoreApi;
  beforeEach(() => {
    store = createMindMapStore();
    store.setState({
      document: makeDocument(), selection: ['reaction'], selectionAnchorId: 'reaction', focusedNodeId: 'reaction',
    });
  });
  afterEach(() => store.getState().reset());

  it('moves the original subtree and valid relationships, restoring focus across both history steps', () => {
    const { cutNodes, pasteNodes, undo, redo } = store.getState();
    cutNodes(['reaction', 'energy']);
    expect(store.getState().document.associations).toBeUndefined();
    store.setState({ selection: ['factors'], selectionAnchorId: 'factors', focusedNodeId: 'factors' });
    pasteNodes('factors');
    const after = store.getState();
    expect(after.document.root.children[0].collapsed).toBe(false);
    expect(after.document.root.children[0].children[1]).toEqual(makeDocument().root.children[0]);
    expect(after.document.associations).toEqual(makeDocument().associations);
    expect(after.document.summaries).toEqual(makeDocument().summaries);
    expect(after).toMatchObject({ clipboard: null, selection: ['reaction'], focusedNodeId: 'reaction', selectionAnchorId: 'reaction' });
    undo();
    expect(store.getState().document.root.children[0].children).toHaveLength(1);
    expect(store.getState()).toMatchObject({ selection: ['factors'], focusedNodeId: 'factors', selectionAnchorId: 'factors' });
    undo();
    expect(store.getState().document).toEqual(makeDocument());
    expect(store.getState()).toMatchObject({ selection: ['reaction'], focusedNodeId: 'reaction', selectionAnchorId: 'reaction' });
    redo();
    redo();
    expect(store.getState().document).toEqual(after.document);
    expect(store.getState().focusedNodeId).toBe('reaction');
  });

  it('keeps copies independent after undoing a cut, including inner links and summary endpoints', () => {
    const { cutNodes, pasteNodes, undo, updateNode } = store.getState();
    cutNodes(['reaction']);
    undo();
    pasteNodes('factors');
    const { document } = store.getState();
    const copy = document.root.children[1].children[1];
    const [energy, carrier] = copy.children;
    expect(copy.id).not.toBe('reaction');
    expect(energy.id).not.toBe('energy');
    expect(document.associations).toHaveLength(3);
    expect(document.associations?.[2]).toMatchObject({ source: energy.id, target: carrier.id });
    expect(document.summaries?.[1]).toMatchObject({ parentId: copy.id, startChildId: energy.id, endChildId: carrier.id });
    updateNode(energy.id, { text: '复制的 ATP' });
    expect(store.getState().document.root.children[0].children[0].text).toBe('ATP');
  });

  it('does not reattach stale links after the remote endpoint is removed', () => {
    const { cutNodes, pasteNodes, deleteNodes } = store.getState();
    cutNodes(['reaction']);
    deleteNodes(['light']);
    pasteNodes('factors');
    expect(store.getState().document.associations?.map(a => a.id)).toEqual(['internal']);
  });

  it('treats a clipboard from another document as a copy even when ids are free', () => {
    store.getState().cutNodes(['reaction']);
    store.setState({ mindmapId: 'other-map' });
    store.getState().pasteNodes('factors');
    expect(store.getState().document.root.children[0].children[1].id).not.toBe('reaction');
    expect(store.getState().document.associations).toHaveLength(1);
  });

  it('pastes two branches from different parents as one selection and one history step', () => {
    const { copyNodes, pasteNodes, undo, redo } = store.getState();
    copyNodes(['energy', 'light']);
    pasteNodes('root');
    const roots = store.getState().document.root.children.slice(2);
    const ids = roots.map(node => node.id);
    expect(roots.map(node => node.text)).toEqual(['ATP', '光照']);
    expect(store.getState()).toMatchObject({ selection: ids, selectionAnchorId: ids[0], focusedNodeId: ids[0] });
    undo();
    expect(store.getState().document).toEqual(makeDocument());
    redo();
    expect(store.getState().selection).toEqual(ids);
    pasteNodes('root');
    expect(new Set([...ids, ...store.getState().selection]).size).toBe(4);
  });

  it.each(['markdown', 'lines'])('selects inserted %s roots instead of the old parent', kind => {
    if (kind === 'markdown') store.getState().pasteMarkdownChildren('root', '- A\n  - child\n- B');
    else store.getState().pasteTextChildren('root', ['A', 'B']);
    const { document, selection, focusedNodeId, selectionAnchorId } = store.getState();
    const ids = document.root.children.slice(2).map(node => node.id);
    expect(selection).toEqual(ids);
    expect(focusedNodeId).toBe(ids[0]);
    expect(selectionAnchorId).toBe(ids[0]);
  });
});
