import React, { useRef } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTranslation } from 'react-i18next';
import { MindMapActiveContext } from '../../MindMapActiveContext';
import { createMindMapStore, MindMapStoreContext } from '../../store';
import { useCanvasAssociationMode } from '../../components/mindmap/hooks/useCanvasAssociationMode';
import { OutlineView } from '../../views/OutlineView';
import { cutNodesWithSystemClipboard } from '../mindMapClipboardActions';
import { useMindMapClipboard } from '../useMindMapClipboard';
import { useMindMapKeyboard } from '../useMindMapKeyboard';

const system = vi.hoisted(() => ({ text: '', pending: null as Promise<string> | null }));
vi.mock('@/utils/clipboardUtils', () => ({
  copyTextToClipboard: async (text: string) => { system.text = text; },
  readTextFromClipboard: async () => system.pending ?? system.text,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

function makeStore() {
  const store = createMindMapStore();
  store.setState({
    document: {
      version: '1.0', meta: { createdAt: '2026-12-19T00:00:00Z' },
      root: { id: 'root', text: '课程', children: [
        { id: 'a', text: '光反应', children: [{ id: 'a1', text: 'ATP', children: [] }] },
        { id: 'b', text: '影响因素', children: [] },
      ] },
    },
    selection: ['a'], focusedNodeId: 'a', selectionAnchorId: 'a',
  });
  return store;
}

function Canvas({ store }: { store: ReturnType<typeof makeStore> }) {
  const ref = useRef<HTMLDivElement>(null);
  const { t } = useTranslation('mindmap');
  useMindMapKeyboard({ containerRef: ref });
  useMindMapClipboard();
  return (
    <div ref={ref}>
      {['root', 'a', 'b'].map(id => (
        <div key={id} className="react-flow__node" data-id={id}>
          <div tabIndex={0} role="treeitem">{id}</div>
        </div>
      ))}
      <input aria-label="search" />
      <button onClick={() => cutNodesWithSystemClipboard(store, ['a'], t)}>cut</button>
    </div>
  );
}

function Outline() {
  useMindMapClipboard();
  return <OutlineView keymap="deep-student" descriptionPreview="full" />;
}

function setup(mode: 'outline' | 'canvas') {
  const store = makeStore();
  const result = render(
    <MindMapStoreContext.Provider value={store}>
      <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
        {mode === 'outline' ? <Outline /> : <Canvas store={store} />}
      </MindMapActiveContext.Provider>
    </MindMapStoreContext.Provider>,
  );
  return { store, ...result };
}

afterEach(() => {
  cleanup();
  system.text = '';
  system.pending = null;
});

describe('clipboard actions across input surfaces', () => {
  it('leaves tab navigation to the surrounding workspace even with a selected node', () => {
    const { store, container } = setup('canvas');
    const tab = container.appendChild(document.createElement('button'));
    tab.setAttribute('role', 'tab');
    tab.focus();
    const before = store.getState().document;
    for (const key of ['Tab', 'ArrowRight', 'Enter', 'Backspace']) {
      expect(fireEvent.keyDown(tab, { key })).toBe(true);
    }
    expect(document.activeElement).toBe(tab);
    expect(store.getState().document).toBe(before);
    expect(store.getState().focusedNodeId).toBe('a');
  });

  it('keeps clipboard and association shortcuts off the mobile toolbar', () => {
    const store = makeStore();
    const link = store.getState().addAssociation('a', 'b', 'link')!;
    function Probe() {
      const ref = useRef<HTMLDivElement>(null);
      useMindMapKeyboard({ containerRef: ref });
      useMindMapClipboard();
      const mode = useCanvasAssociationMode({
        canvasContainerRef: ref, reactFlowInstance: {} as never, storeApi: store,
        layoutNodes: [], associations: store.getState().document.associations,
        focusedNodeId: null, selection: [], associationModeRequest: 0,
        isCanvasActive: true, reciteMode: false, openAssociationContextMenu: vi.fn(),
        lastCompositionEndAtRef: useRef(0),
      });
      return (
        <div className="mindmap-container" tabIndex={-1} data-testid="shell">
          <div ref={ref}>
            <div className="mm-mobile-node-toolbar" role="toolbar">
              <button type="button" onClick={() => mode.setSelectedAssociationId(link)}>Action</button>
            </div>
            <output>{mode.editingAssociationId ? 'editing' : mode.selectedAssociationId ? 'selected' : 'idle'}</output>
          </div>
        </div>
      );
    }
    const { getByRole, getByText, getByTestId } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <Probe />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );
    const button = getByRole('button');
    button.focus();
    const before = store.getState().document;
    for (const key of ['c', 'x', 'v', 'l']) {
      expect(fireEvent.keyDown(button, { key, ctrlKey: true })).toBe(true);
    }
    expect(store.getState().clipboard).toBeNull();
    act(() => store.setState({ selection: [], focusedNodeId: null }));
    fireEvent.click(button);
    for (const key of ['Enter', 'F2', 'Delete', 'Backspace']) {
      expect(fireEvent.keyDown(button, { key })).toBe(true);
    }
    expect(getByText('selected')).toBeTruthy();
    expect(store.getState().document).toBe(before);
    expect(fireEvent.keyDown(button, { key: 'Escape' })).toBe(false);
    expect(getByText('idle')).toBeTruthy();
    expect(document.activeElement).toBe(getByTestId('shell'));
  });

  it('uses the same cut when mixing menu and keyboard and returns DOM focus on two undos', async () => {
    const { store, getByText } = setup('canvas');
    getByText('a').focus();
    fireEvent.click(getByText('cut'));
    expect(document.activeElement).toBe(getByText('root'));
    fireEvent.keyDown(getByText('root'), { key: 'ArrowDown' });
    expect(store.getState().selection).toEqual(['b']);
    expect(document.activeElement).toBe(getByText('b'));
    fireEvent.keyDown(getByText('b'), { key: 'v', metaKey: true });
    await waitFor(() => expect(store.getState().focusedNodeId).toBe('a'));
    expect(store.getState().document.root.children[0].children[0].children[0].id).toBe('a1');
    expect(document.activeElement).toBe(getByText('a'));
    fireEvent.keyDown(getByText('a'), { key: 'z', metaKey: true });
    expect(document.activeElement).toBe(getByText('b'));
    fireEvent.keyDown(getByText('b'), { key: 'z', metaKey: true });
    expect(document.activeElement).toBe(getByText('a'));
  });

  it('follows a pasted node mounted after async canvas layout and never steals focus from search', async () => {
    const { store, getByText, getByLabelText, container } = setup('canvas');
    getByText('a').focus();
    act(() => store.getState().pasteTextChildren('a', ['新主题']));
    const wrapper = document.createElement('div');
    wrapper.className = 'react-flow__node';
    wrapper.dataset.id = store.getState().focusedNodeId!;
    const item = document.createElement('div');
    item.setAttribute('role', 'treeitem');
    item.tabIndex = 0;
    wrapper.appendChild(item);
    container.firstElementChild!.appendChild(wrapper);
    await waitFor(() => expect(document.activeElement).toBe(item));
    getByLabelText('search').focus();
    act(() => store.getState().undo());
    expect(document.activeElement).toBe(getByLabelText('search'));
  });

  it('cuts the current draft before blur and lets history choose the restored outline row', async () => {
    const { store, container } = setup('outline');
    const input = () => container.querySelector<HTMLTextAreaElement>('textarea[data-mm-outline-input="true"]')!;
    fireEvent.change(input(), { target: { value: '光反应（修订）' } });
    fireEvent.keyDown(input(), { key: 'x', metaKey: true });
    expect(store.getState().clipboard?.nodes[0].text).toBe('光反应（修订）');
    expect(input().value).toBe('课程');
    fireEvent.keyDown(input(), { key: 'z', metaKey: true });
    await waitFor(() => expect(input().value).toBe('光反应（修订）'));
    expect(store.getState().focusedNodeId).toBe('a');
    fireEvent.keyDown(input(), { key: 'z', metaKey: true, shiftKey: true });
    await waitFor(() => expect(input().value).toBe('课程'));
    expect(store.getState().focusedNodeId).toBe('root');
  });

  it('keeps selected text on the native clipboard path and honors a newer external paste', async () => {
    const { store, container } = setup('outline');
    const input = container.querySelector<HTMLTextAreaElement>('textarea[data-mm-outline-input="true"]')!;
    input.setSelectionRange(0, 2);
    expect(fireEvent.keyDown(input, { key: 'x', ctrlKey: true })).toBe(true);
    expect(store.getState().clipboard).toBeNull();
    input.setSelectionRange(1, 1);
    fireEvent.keyDown(input, { key: 'c', ctrlKey: true });
    system.text = '合';
    fireEvent.keyDown(input, { key: 'v', ctrlKey: true });
    await waitFor(() => expect(input.value).toBe('光合反应'));
    fireEvent.keyDown(input, { key: 'c', ctrlKey: true });
    expect(store.getState().clipboard?.nodes[0].text).toBe('光合反应');
    expect(store.getState().document.root.children[0].children).toHaveLength(1);
  });

  it('leaves the native selection intact after a draft became dirty while waiting for paste', async () => {
    const { store, container } = setup('outline');
    const input = container.querySelector<HTMLTextAreaElement>('textarea[data-mm-outline-input]')!;
    input.setSelectionRange(1, 1);
    fireEvent.keyDown(input, { key: 'c', ctrlKey: true });
    let finish!: (text: string) => void;
    system.pending = new Promise(resolve => { finish = resolve; });
    fireEvent.keyDown(input, { key: 'v', ctrlKey: true });
    fireEvent.change(input, { target: { value: '新输入' } });
    input.setSelectionRange(0, 2);
    expect(fireEvent.keyDown(input, { key: 'x', ctrlKey: true })).toBe(true);
    await act(async () => finish('延迟回执'));
    expect(input.value).toBe('新输入');
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 2]);
    expect(store.getState().clipboard?.nodes[0].text).toBe('光反应');
  });

  it('does not add old clipboard rows to a newly imported document reusing the same node id', async () => {
    const { store, getByText } = setup('canvas');
    let finish!: (text: string) => void;
    system.pending = new Promise(resolve => { finish = resolve; });
    fireEvent.keyDown(getByText('a'), { key: 'v', ctrlKey: true });
    const imported = makeStore().getState().document;
    act(() => store.getState().setDocument(imported));
    await act(async () => finish('旧一\n旧二'));
    expect(store.getState().document).toBe(imported);
  });

  it('preserves a newer cut when an older structured paste resolves', async () => {
    const { store, getByText } = setup('canvas');
    let finish!: (text: string) => void;
    system.pending = new Promise(resolve => { finish = resolve; });
    fireEvent.keyDown(getByText('a'), { key: 'v', ctrlKey: true });
    act(() => store.getState().cutNodes(['b']));
    const after = store.getState();
    await act(async () => finish('旧一\n旧二'));
    expect(store.getState().clipboard).toBe(after.clipboard);
    expect(store.getState().document).toBe(after.document);
  });
});
