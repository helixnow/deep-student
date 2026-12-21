import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as platform from '@/utils/platform';
import { createMindMapStore, MindMapStoreContext } from '../../../store';
import { SummaryBraceOverlay } from '../SummaryBraceOverlay';
import '@/i18n';

afterEach(cleanup);

function setup() {
  const store = createMindMapStore();
  const get = store.getState;
  const children = ['a', 'b', 'c', 'd'].map((id) => ({
    id, text: id, children: [{ id: id + '1', text: id + '1', children: [] }],
  }));
  const root = { id: 'root', text: 'root', children };
  const selection = ['b', 'c'];
  store.setState({ document: { ...get().document, root }, selection, focusedNodeId: null });
  const id = get().addSummaryBrace(selection, '初稿')!;
  get().updateSummaryBrace(id, '知识点');
  const mount = (readonly = false) => render(
    <MindMapStoreContext.Provider value={store}>
      <SummaryBraceOverlay
        direction="right"
        root={root}
        summaries={get().document.summaries}
        readonly={readonly}
        onUpdateLabel={get().updateSummaryBrace}
        layoutNodeById={new Map([root, ...children].map((node, index) => [
          node.id, { position: { x: index ? 180 : 0, y: index * 56 } },
        ]))}
      />
    </MindMapStoreContext.Provider>,
  );
  return { get, id, mount, selection };
}

describe('summary range', () => {
  it('uses the non-composing Gboard line break after a composing Enter without requiring blur', async ({ onTestFinished }) => {
    const android = vi.spyOn(platform, 'isAndroid').mockReturnValue(true);
    onTestFinished(() => android.mockRestore());
    const { get, mount, selection } = setup();
    mount();
    fireEvent.click(screen.getByText('知识点'));
    const input = screen.getByTestId('mm-summary-brace-input');
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'Dhg' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13, isComposing: true });
    const lineBreak = (isComposing: boolean) => fireEvent(input, new InputEvent('beforeinput', {
      inputType: 'insertLineBreak', isComposing, bubbles: true, cancelable: true,
    }));
    lineBreak(true);
    expect(input).toHaveFocus();
    expect(lineBreak(false)).toBe(false);
    expect(screen.queryByTestId('mm-summary-brace-input')).not.toBeInTheDocument();
    expect(get().document.summaries?.[0].label).toBe('Dhg');
    expect(get()).toMatchObject({ selection, focusedNodeId: null });
    await new Promise(requestAnimationFrame);
    fireEvent.click(screen.getByText('知识点'));
    fireEvent.keyDown(screen.getByTestId('mm-summary-brace-input'), { key: 'Escape' });
    expect(screen.queryByTestId('mm-summary-brace-input')).not.toBeInTheDocument();
  });

  it('keeps word selections in the title and commits once with the visible Done button', () => {
    const { get, mount, selection } = setup();
    mount();
    const version = get()._documentVersion;
    fireEvent.click(screen.getByText('知识点'));
    const input = screen.getByTestId('mm-summary-brace-input');
    expect(input).toHaveAttribute('enterkeyhint', 'done');
    fireEvent.change(input, { target: { value: '解题思路' } });
    fireEvent.doubleClick(input);
    expect(input).toHaveValue('解题思路');
    expect(screen.queryByTestId('mm-summary-range-trigger')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('mm-summary-brace-done'));
    expect(get().document.summaries?.[0].label).toBe('解题思路');
    expect(get()._documentVersion).toBe(version + 1);
    expect(get()).toMatchObject({ selection, focusedNodeId: null });
    expect(screen.queryByTestId('mm-summary-range')).not.toBeInTheDocument();
  });

  it('keeps edits local until confirmation and undoes the range separately from the label', () => {
    const { get, mount, selection } = setup();
    const before = get();
    mount();
    const trigger = screen.getByTestId('mm-summary-range-trigger');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.getByTestId('mm-summary-range-start').querySelector('option[value="c"]')).toBeNull();
    expect(screen.getByTestId('mm-summary-range-end').querySelector('option[value="b"]')).toBeNull();
    expect(screen.getByTestId('mm-summary-range-confirm')).toBeDisabled();
    fireEvent.change(screen.getByTestId('mm-summary-range-start'), { target: { value: 'a' } });
    fireEvent.click(screen.getByTestId('mm-summary-range-cancel'));
    expect(get()).toBe(before);
    fireEvent.click(trigger);
    expect(screen.getByTestId('mm-summary-range-start')).toHaveValue('b');
    fireEvent.change(screen.getByTestId('mm-summary-range-end'), { target: { value: 'd' } });
    fireEvent.click(screen.getByTestId('mm-summary-range-confirm'));
    expect(get().document.root).toBe(before.document.root);
    expect(get().document.summaries?.[0]).toMatchObject({ startChildId: 'b', endChildId: 'd', label: '知识点' });
    expect(get().history.past.length).toBe(before.history.past.length + 1);
    expect(get()).toMatchObject({ selection, focusedNodeId: null });
    get().undo();
    expect(get().document.summaries).toEqual(before.document.summaries);
    expect(get()).toMatchObject({ selection, focusedNodeId: null });
    get().redo();
    expect(get().document.summaries?.[0].endChildId).toBe('d');
  });

  it('rejects stale, duplicate, single-node, reversed, cross-parent and unchanged ranges without history', () => {
    const { get, id } = setup();
    get().addSummaryBrace(['a', 'd'], '整段');
    const before = get();
    for (const [start, end] of [['missing', 'd'], ['a', 'd'], ['a', 'a'], ['d', 'b'], ['a', 'b1'], ['b', 'c']]) {
      expect(get().setSummaryBraceRange(id, start, end)).toBe(false);
      expect(get()).toBe(before);
    }
  });

  it('does not expose range controls in read-only mode', () => {
    setup().mount(true);
    expect(screen.getByTestId('mm-summary-brace-pill')).toBeInTheDocument();
    expect(screen.queryByTestId('mm-summary-range-trigger')).not.toBeInTheDocument();
  });
});
