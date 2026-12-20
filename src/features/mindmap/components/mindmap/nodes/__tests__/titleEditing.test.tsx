import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
