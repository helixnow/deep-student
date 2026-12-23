import { describe, expect, it } from 'vitest';
import { createMindMapStore } from '../mindmapStore';
import { commitReciteSession } from '../../utils/reciteStats';
import { buildReciteMissCards } from '../../utils/reciteCards';

function sample() {
  const store = createMindMapStore();
  const root = {
    id: 'root', text: '光合作用',
    children: [
      { id: 'light', text: '光反应', children: [
        { id: 'atp', text: 'ATP', blankedRanges: [{ start: 0, end: 3 }], children: [] },
      ] },
      ...['实验设计', '对照组'].map((text, i) => ({
        id: 'group' + i, text, collapsed: true,
        children: [{ id: 'leaf' + i, text: '气泡' + i, children: [] }],
      })),
    ],
  };
  store.setState({ document: { ...store.getState().document, root },
    selection: ['light', 'atp'], selectionAnchorId: 'atp', focusedNodeId: 'light' });
  return store;
}

describe('temporary search navigation', () => {
  it('exits a focused branch only for outside results, restoring it on cancellation or a local match', () => {
    const { getState } = sample();
    getState().setViewRootId('light');
    getState().setSearchFilterMode(false);
    getState().search('气泡');
    expect(getState()).toMatchObject({ viewRootId: null, focusedNodeId: 'leaf0', selection: [] });
    getState().search('ATP');
    expect(getState()).toMatchObject({ viewRootId: 'light', focusedNodeId: 'atp' });
    getState().search('气泡');
    getState().clearSearch();
    expect(getState()).toMatchObject({ viewRootId: 'light', focusedNodeId: 'light', selection: ['light', 'atp'] });
    getState().search('气泡');
    getState().nextSearchResult();
    getState().clearSearch({ keepLocation: true });
    expect(getState()).toMatchObject({
      viewRootId: null, focusedNodeId: 'leaf1', selection: [], isDirty: false, history: { past: [] },
    });
    expect(getState().document.root.children[2].collapsed).toBe(false);
    getState().destroy();
  });

  it('opens just the matching path and restores focus, selection and folds on Escape', () => {
    const { getState } = sample();
    const original = getState().document.root;
    getState().search('气泡');
    expect(getState().document.root.children[1].collapsed).toBe(false);
    getState().nextSearchResult();
    expect(getState().focusedNodeId).toBe('leaf1');
    expect(getState().document.root.children[1].collapsed).toBe(true);
    expect(getState().document.root.children[2].collapsed).toBe(false);
    getState().setSearchFilterMode(true);
    expect(getState().selection).toEqual([]);
    getState().clearSearch();
    expect(getState().document.root).toBe(original);
    expect(getState()).toMatchObject({ focusedNodeId: 'light', selection: ['light', 'atp'],
      selectionAnchorId: 'atp', isDirty: false, history: { past: [] } });
  });

  it('cleans up on a non-match and on clearing input, but preserves an intentional edit', () => {
    const { getState } = sample();
    getState().search('气泡');
    getState().search('其它');
    expect(getState().document.root.children[1].collapsed).toBe(true);
    getState().search('');
    expect(getState().focusedNodeId).toBe('light');
    getState().search('气泡');
    getState().setSelection(['leaf0']);
    getState().updateNode('leaf0', { text: '气泡数量' });
    getState().clearSearch();
    expect(getState().document.root.children[1]).toMatchObject({
      collapsed: false, children: [{ text: '气泡数量' }],
    });
    expect(getState().selection).toEqual(['leaf0']);
    getState().destroy();
  });
});

it('allows self-correction while keeping ungraded views out of attempts and card candidates', () => {
  const { getState } = sample();
  const stats = () => commitReciteSession({}, getState().document.root, getState().reciteSessionLog);
  const cards = () => buildReciteMissCards(getState().document.root, getState().reciteSessionLog);
  getState().setReciteMode(true);
  getState().markBlanksPresented('atp', [0]);
  getState().revealBlank('atp', 0);
  expect(stats()).toEqual({});
  expect(cards()).toEqual([]);
  getState().gradeReciteBlank(true);
  expect(cards()).toHaveLength(1);
  expect(stats().atp[0]).toMatchObject({ attempts: 1, misses: 1 });
  getState().gradeReciteBlank(false);
  getState().resetAllBlanks();
  getState().gradeReciteBlank(true);
  expect(cards()).toHaveLength(0);
  expect(stats().atp[0]).toMatchObject({ attempts: 1, misses: 0 });
});
