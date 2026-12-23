import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMindMapStore, MindMapStoreContext, useMindMapStore } from '../../../../store';
import { findNodeById } from '../../../../utils/node/find';
import * as platform from '@/utils/platform';
import { useCoarsePointer } from '../../../../hooks/useCoarsePointer';
import { NodeContent } from '../NodeContent';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

function Editor() {
  const touch = useCoarsePointer();
  const root = useMindMapStore(state => state.document.root);
  const id = useMindMapStore(state => state.editingNodeId);
  const node = id && findNodeById(root, id);
  return (
    <div className={touch ? 'mm-canvas-edit-host mm-touch-editing' : 'mm-canvas-edit-host'}>
      <div className="react-flow__node">
        {node && <NodeContent key={node.id} nodeId={node.id} text={node.text} isRoot={node === root} isEditing />}
      </div>
    </div>
  );
}

function setup(atRoot = false) {
  const store = createMindMapStore();
  const root = store.getState().document.root.id;
  const branch = store.getState().addNode(root);
  store.getState().updateNode(branch, { text: '光反应' });
  const id = atRoot ? root : store.getState().addNode(branch);
  store.setState({ focusedNodeId: id, editingNodeId: id, selection: [id] });
  render(<MindMapStoreContext.Provider value={store}><Editor /></MindMapStoreContext.Provider>);
  return { get: store.getState, branch, id };
}

const input = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const button = (name: string) => screen.getByRole('button', { name });
const softReturn = () => fireEvent(input(), new InputEvent('beforeinput', {
  inputType: 'insertLineBreak', bubbles: true, cancelable: true,
}));

afterEach(cleanup);

describe('canvas topic editing', () => {
  function virtualEditor(field: 'text' | 'note') {
    const store = createMindMapStore();
    const root = store.getState().document.root;
    store.setState(field === 'text' ? { editingNodeId: root.id } : { editingNoteNodeId: root.id });
    const editor = (
      <MindMapStoreContext.Provider value={store}>
        <NodeContent nodeId={root.id} text={root.text} isRoot isEditing={field === 'text'} isEditingNote={field === 'note'} />
      </MindMapStoreContext.Provider>
    );
    const { rerender } = render(editor);
    return { get: store.getState, root, hide: () => rerender(<></>), show: () => rerender(editor) };
  }

  it.each(['text', 'note'] as const)('retains %s and its selection across viewport culling without committing', field => {
    const { get, root, hide, show } = virtualEditor(field);
    type('标题\n第二行');
    input().setSelectionRange(3, 5);
    hide();
    expect(get().document.root).toBe(root);
    show();
    expect(input()).toHaveFocus();
    expect(input()).toHaveValue('标题\n第二行');
    expect([input().selectionStart, input().selectionEnd]).toEqual([3, 5]);
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(get().document.root).toBe(root);
    expect(get().history.past).toHaveLength(0);
  });

  it('keeps word selection in a note and commits once on a switch while offscreen', () => {
    const { get, root, hide } = virtualEditor('note');
    type('复习\n要点');
    fireEvent.doubleClick(input());
    expect(get().editingNoteNodeId).toBe(root.id);
    expect(get().editingNodeId).toBeNull();
    hide();
    act(() => get().setCurrentView('outline'));
    expect(get().document.root.note).toBe('复习\n要点');
    expect(get()._documentVersion).toBe(1);
  });

  it('edits a touch note outside the zoomed node, previews math and appends at the caret in one undo step', () => {
    const store = createMindMapStore();
    const root = store.getState().document.root;
    const note = '几何重数 $g(\\lambda)=1$';
    store.setState({ document: { ...store.getState().document, root: { ...root, note } } });
    store.getState().setEditingNoteNodeId(root.id);
    const before = store.getState().history.past.length;
    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <div className="mm-canvas-edit-host mm-touch-editing">
          <div className="react-flow__node">
            <NodeContent nodeId={root.id} text={root.text} note={note} isRoot isEditingNote />
          </div>
        </div>
      </MindMapStoreContext.Provider>,
    );
    expect(input()).toHaveFocus();
    expect(input().closest('.react-flow__node')).toBeNull();
    expect(input().closest('.mm-canvas-edit-host')).not.toBeNull();
    expect(container.querySelector('.mm-note-preview .katex')).not.toBeNull();
    expect([input().selectionStart, input().selectionEnd]).toEqual([note.length, note.length]);
    input().setRangeText('，不能对角化', input().selectionStart, input().selectionEnd, 'end');
    fireEvent.input(input());
    expect(fireEvent.pointerDown(button('完成'))).toBe(false);
    fireEvent.click(button('完成'));
    expect(store.getState().editingNoteNodeId).toBeNull();
    expect(store.getState().document.root.note).toBe(note + '，不能对角化');
    expect(store.getState().history.past).toHaveLength(before + 1);
    act(() => store.getState().undo());
    expect(store.getState().document.root.note).toBe(note);
  });

  it('saves a detached title when the user finishes editing, but never revives discarded edits', () => {
    const { get, root, hide, show } = virtualEditor('text');
    type('暂存');
    hide();
    act(() => get().setEditingNodeId(null));
    expect(get().document.root.text).toBe('暂存');
    act(() => get().setEditingNodeId(root.id));
    show();
    type('丢弃');
    hide();
    act(() => get().destroy());
    act(() => get().setEditingNodeId(null));
    expect(get().document.root.text).toBe('暂存');
  });

  it('keeps the draft focused while adding siblings and children and inserting a line at the selection', () => {
    const { get } = setup();
    expect(button('同级')).toBeDisabled();
    expect(button('子级')).toBeDisabled();
    type('ATP');
    expect(fireEvent.pointerDown(button('同级'))).toBe(false);
    fireEvent.click(button('同级'));
    expect(input()).toHaveFocus();
    expect(get().selection).toEqual([get().editingNodeId]);
    type('NADPH');
    fireEvent.click(button('子级'));
    type('电子传递链');
    input().setSelectionRange(2, 4);
    fireEvent.click(button('换行'));
    expect(input().value).toBe('电子\n链');
    expect(input().selectionStart).toBe(3);
    fireEvent.click(button('完成'));
    expect(get().editingNodeId).toBeNull();
    const leaves = get().document.root.children[0].children;
    expect(leaves.map(n => n.text)).toEqual(['ATP', 'NADPH']);
    expect(leaves[1].children[0].text).toBe('电子\n链');
  });

  it('does not let Shift+Tab discard an empty new topic or outdent past the document root', () => {
    const { get, id } = setup();
    expect(fireEvent.keyDown(input(), { key: 'Tab', shiftKey: true })).toBe(false);
    expect(get().document.root.children[1].id).toBe(id);
    expect(input()).toHaveFocus();
    type('暗反应');
    expect(fireEvent.keyDown(input(), { key: 'Tab', shiftKey: true })).toBe(false);
    expect(get().editingNodeId).toBe(id);
    expect(input().value).toBe('暗反应');
    fireEvent.click(button('完成'));
    expect(get().document.root.children[1].text).toBe('暗反应');
  });

  it('keeps root sibling disabled and maps Return to a child', () => {
    const { get } = setup(true);
    expect(button('同级')).toBeDisabled();
    expect(button('子级')).toBeEnabled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(get().document.root.children[1].id).toBe(get().editingNodeId);
  });

  it.each(['Escape', 'blur', 'draft'])('cancels an uncommitted topic on %s without an undo step', exit => {
    const { get, id } = setup(true);
    const before = get();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(get().document.root.children).toHaveLength(2);
    if (exit === 'draft') type('尚未确认');
    if (exit === 'blur') fireEvent.blur(input());
    else fireEvent.keyDown(input(), { key: 'Escape' });
    expect(get().history).toEqual(before.history);
    expect(get().document.root).toBe(before.document.root);
    expect(get().focusedNodeId).toBe(id);
    expect(get().selection).toEqual([id]);
    act(() => get().undo());
    expect(get().document.root.children).toHaveLength(1);
    expect(get().document.root.children[0].text).toBe('');
  });

  it('preserves a pending redo when a new topic is canceled', () => {
    const { get, id } = setup(true);
    act(() => {
      get().undo();
      get().setEditingNodeId(id);
    });
    fireEvent.keyDown(input(), { key: 'Tab' });
    fireEvent.keyDown(input(), { key: 'Escape' });
    act(() => get().redo());
    expect(get().document.root.children.map(node => node.text)).toEqual(['光反应']);
  });

  it('undoes and redoes a new topic together with its first title', () => {
    const { get } = setup(true);
    fireEvent.keyDown(input(), { key: 'Enter' });
    type('光合作用');
    fireEvent.blur(input());
    act(() => get().undo());
    expect(get().document.root.children.map(node => node.text)).toEqual(['光反应']);
    act(() => get().redo());
    expect(get().document.root.children.map(node => node.text)).toEqual(['光反应', '光合作用']);
  });

  it('does not roll back intervening changes when canceling an empty title', () => {
    const { get, id } = setup();
    act(() => get().updateNode(id, { note: '保留这条备注' }, { skipHistory: true }));
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(findNodeById(get().document.root, id)?.note).toBe('保留这条备注');
  });

  it('maps keyCode 229 and a native insertLineBreak to one new sibling while preserving pasted lines', () => {
    const { get } = setup();
    fireEvent.input(input(), { target: { value: 'ATP\n合成' }, inputType: 'insertFromPaste' });
    fireEvent.keyDown(input(), { key: 'Unidentified', keyCode: 229 });
    expect(softReturn()).toBe(false);
    const leaves = get().document.root.children[0].children;
    expect(leaves.map(n => n.text)).toEqual(['ATP\n合成', '']);
    expect(get().editingNodeId).toBe(leaves[1].id);
    expect(input()).toHaveFocus();
  });

  it('handles non-cancelable return without committing the inserted newline', () => {
    const { get } = setup();
    type('ATP');
    fireEvent.input(input(), { target: { value: 'A\nTP' }, inputType: 'insertLineBreak' });
    expect(get().document.root.children[0].children.map(n => n.text)).toEqual(['ATP', '']);
  });

  it('keeps phone controls with an attached mouse and accepts Gboard line break after prediction', ({ onTestFinished }) => {
    const mobile = vi.spyOn(platform, 'isMobilePlatform').mockReturnValue(true);
    const android = vi.spyOn(platform, 'isAndroid').mockReturnValue(true);
    onTestFinished(() => {
      mobile.mockRestore();
      android.mockRestore();
    });
    const { get } = setup();
    expect(button('同级').closest('.mm-touch-editing')).toBeTruthy();
    fireEvent.compositionStart(input());
    type('ATP');
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    expect(get().document.root.children[0].children).toHaveLength(1);
    fireEvent.compositionEnd(input());
    softReturn();
    expect(get().document.root.children[0].children.map(n => n.text)).toEqual(['ATP', '']);
  });

  it('leaves candidate confirmation to the IME, including WebKit trailing Enter', () => {
    const { get, id } = setup();
    fireEvent.compositionStart(input());
    type('能量');
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    fireEvent.compositionEnd(input());
    softReturn();
    expect(get().editingNodeId).toBe(id);
    expect(get().document.root.children[0].children).toHaveLength(1);
    expect(input().value).toBe('能量');
  });
});
