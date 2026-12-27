import React from 'react';
import { EditorView } from '@codemirror/view';
import { findCodeMatches, type CodeSearchRequest } from '@/features/learning-hub/apps/views/codePreviewSearch.worker';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentViewProps } from '@/features/learning-hub/apps/UnifiedAppPanel';
import { TextFilePreview } from '@/features/learning-hub/apps/views/TextFilePreview';
import { tableReference } from '@/features/learning-hub/apps/views/TextFilePreviewSelection';
import { SelectionTargetSessionProvider } from '@/shared/selection/SelectionTargetSessionContext';
import FilePreviewAppWindow, { findTextRanges } from '../FilePreviewAppWindow';
import { QuickLookHost, requestQuickLook, closeQuickLook } from '../quickLook';

const { get, save, open, notify, attach, referenceToChat } = vi.hoisted(() => ({
  get: vi.fn(), save: vi.fn(), open: vi.fn(), notify: vi.fn(),
  attach: vi.fn(), referenceToChat: vi.fn(),
}));
vi.mock('@/dstu', () => ({ dstu: { get } }));
vi.mock('@/features/learning-hub/apps/views/NoteContentView', () => ({ default: () => null }));
vi.mock('@/features/learning-hub/apps/views/FileContentView', () => ({
  default: ({ node, focusScopeId }: ContentViewProps) => node.name.endsWith('.csv')
    ? <TextFilePreview fileName={node.name} resourceId={node.id} focusScopeId={focusScopeId}
        sourceRevision="v1" content={'item,amount\nA,12\nB,27\nC,50'} />
    : node.name.endsWith('.ts')
      ? <TextFilePreview fileName={node.name} resourceId={node.id} content={
          node.name === 'delayed.ts' ? 'export const id = 1;\n'.repeat(500) + '// TAIL_MARKER' : 'const id = 1;\nconst value = id;'
        } />
      : <pre data-scope={focusScopeId}>{node.name}</pre>,
}));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({
  useReferenceToChat: () => ({ canReferenceToChat: () => true, referenceToChat }),
}));
vi.mock('@/features/chat', () => ({ selectionToChat: attach, MAX_SELECTION_TEXT_CHARS: 20_000 }));
vi.mock('@/shared/notes/useSaveAsNoteFlow', () => ({
  useSaveAsNoteFlow: () => ({ start: vi.fn(), pickerProps: {} }),
  SaveAsNoteFolderPicker: () => null,
}));
vi.mock('@/features/learning-hub/apps/views/saveResourceToDevice', () => ({
  saveResourceToDevice: save,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/utils/systemFileOpener', () => ({
  canOpenFilesExternally: () => true,
  canRevealInFolder: () => true,
  openFileExternally: open,
  revealFileOrOpen: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (_: string, { id }: { id: string }) => '/blob/' + id,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

const props = {
  windowId: 'preview-1', isActive: true, isVisible: true, launchPayload: undefined,
  onTitleChange: vi.fn(), requestClose: vi.fn(),
};
function resource(id: string) {
  return { ok: true, value: { id, type: 'file', name: id + '.txt' } };
}
beforeEach(() => {
  vi.clearAllMocks();
  get.mockImplementation(async (path: string) => resource(path.slice(1)));
  save.mockResolvedValue({ canceled: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('file preview window', () => {
  it('hands off a search started before the virtual document loads and releases the selection on Escape', async () => {
    // jsdom lacks the range geometry used by CodeMirror's viewport measurement.
    const createRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => Object.assign(createRange(), {
      getClientRects: () => [], getBoundingClientRect: () => new DOMRect(),
    }));
    let load!: (value: unknown) => void;
    get.mockReturnValue(new Promise(resolve => { load = resolve; }));
    vi.stubGlobal('Worker', class {
      onmessage!: (result: { data: ReturnType<typeof findCodeMatches> }) => void;
      postMessage(request: CodeSearchRequest) { this.onmessage({ data: findCodeMatches(request) }); }
      terminate() {}
    });
    render(<FilePreviewAppWindow {...props} instanceKey="delayed" />);
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    const old = await screen.findByRole('searchbox', { name: 'filePreview.search' });
    fireEvent.change(old, { target: { value: 'TAIL_MARKER' } });
    await act(async () => load({ ok: true, value: { id: 'delayed', name: 'delayed.ts', type: 'file', previewType: 'text' } }));
    const editor = EditorView.findFromDOM(await screen.findByLabelText('codePreview.label'))!;
    await waitFor(() => expect(old).not.toBeInTheDocument());
    const search = screen.getByRole('searchbox');
    expect(search).toHaveValue('TAIL_MARKER');
    expect(search).toHaveFocus();
    expect(screen.getByText('1 / 1')).toBeTruthy();
    expect(editor.state.doc.lineAt(editor.state.selection.main.head).number).toBe(501);
    editor.contentDOM.focus();
    fireEvent.keyDown(editor.contentDOM, { key: 'a', ctrlKey: true });
    expect(editor.state.selection.main.to).toBe(editor.state.doc.length);
    fireEvent.keyDown(editor.contentDOM, { key: 'Escape' });
    expect(editor.state.selection.main.empty).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'filePreview.referenceToChat' }));
    expect(referenceToChat).toHaveBeenCalledWith(expect.objectContaining({ metadata: { title: 'delayed.ts' } }));
  });

  it('forwards find to code and uses the full model selection over a partial DOM selection', async () => {
    get.mockResolvedValue({ ok: true, value: { id: 'code', name: 'sample.ts', type: 'file', previewType: 'text' } });
    render(<FilePreviewAppWindow {...props} instanceKey="code" />);
    const editor = EditorView.findFromDOM(await screen.findByLabelText('codePreview.label'))!;
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    expect(screen.getByRole('searchbox', { name: 'codePreview.find' })).toHaveFocus();
    act(() => editor.dispatch({ selection: { anchor: 0, head: editor.state.doc.length } }));
    const range = document.createRange();
    range.selectNodeContents(editor.contentDOM.querySelector('.cm-line')!);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.click(screen.getByRole('button', { name: 'filePreview.referenceToChat' }));
    expect(referenceToChat).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { title: 'sample.ts', selectedText: 'const id = 1;\nconst value = id;', locator: 'lines:1-2' },
    }));
  });

  it('uses the selected CSV cells in the originating session, including after reopening', async () => {
    const csv = { id: 'file_csv', sourceId: 'other-id', name: 'amounts.csv', type: 'file' };
    get.mockResolvedValue({ ok: true, value: csv });
    const preview = () => render(
      <SelectionTargetSessionProvider value="origin">
        <FilePreviewAppWindow {...props} instanceKey={csv.id} />
      </SelectionTargetSessionProvider>,
    );
    const view = preview();
    fireEvent.click(await screen.findByRole('cell', { name: 'B2 12' }));
    fireEvent.click(screen.getByRole('cell', { name: 'B3 27' }), { shiftKey: true });
    const quote = () => screen.findByRole('button', { name: 'filePreview.attachCells' });
    fireEvent.click(await quote());
    const selected = {
      text: '12\n27', targetSessionId: 'origin',
      source: { kind: 'document', sourceId: csv.id, title: csv.name, locator: 'cells:B2:B3',
        anchorUri: tableReference('B2:B3', csv.id, 'v1')!.anchorUri },
    };
    await waitFor(() => expect(attach).toHaveBeenCalledWith(selected));
    view.unmount();
    preview();
    fireEvent.click(await quote());
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(2));
    expect(attach).toHaveBeenLastCalledWith(selected);
    expect(referenceToChat).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'learningHub:filePreview.csvClear' }));
    fireEvent.click(screen.getByRole('button', { name: 'filePreview.referenceToChat' }));
    expect(referenceToChat).toHaveBeenCalledWith(expect.objectContaining({
      sourceId: csv.sourceId, target: expect.objectContaining({ sessionId: 'origin' }),
    }));
  });

  it('keeps selections local to the originating window when two file readers are mounted', async () => {
    get.mockImplementation(async (path: string) => ({
      ok: true, value: { id: path.slice(1), type: 'file', name: 'same.csv' },
    }));
    const left = render(<FilePreviewAppWindow {...props} instanceKey="left" />);
    const right = render(<FilePreviewAppWindow {...props} windowId="preview-2" instanceKey="right" />);
    const a = within(left.container);
    const b = within(right.container);
    fireEvent.click(await a.findByRole('cell', { name: 'B2 12' }));
    fireEvent.click(await b.findByRole('cell', { name: 'B3 27' }));
    fireEvent.click(a.getByRole('button', { name: 'learningHub:filePreview.csvClear' }));
    expect(a.getByRole('button', { name: 'filePreview.referenceToChat' })).toBeEnabled();
    fireEvent.click(b.getByRole('button', { name: 'filePreview.attachCells' }));
    await waitFor(() => expect(attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: '27', source: expect.objectContaining({ sourceId: 'right', locator: 'cells:B3' }),
    })));
    expect(referenceToChat).not.toHaveBeenCalled();
  });

  it.each([
    ['short', 'csvStale'],
    ['x'.repeat(20_001), 'csvTooLarge'],
  ])('does not send the whole file for a range without a usable anchor ($1)', async (selectedText, key) => {
    render(<FilePreviewAppWindow {...props} instanceKey="a" />);
    fireEvent(await screen.findByText('a.txt'), new CustomEvent('file-preview-selection', {
      bubbles: true, detail: { locator: 'cells:B2:B3', selectedText },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'filePreview.attachCells' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('warning', 'learningHub:filePreview.' + key));
    expect(referenceToChat).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
  });

  it('locates literal text in the original node after Unicode case expansion', () => {
    const root = document.createElement('pre');
    root.textContent = 'İ A+B a+b';
    const ranges = findTextRanges(root, 'a+b');
    expect(ranges.map((range) => range.toString())).toEqual(['A+B', 'a+b']);
  });

  it('disables old actions while the next resource is missing and uses only the retried node', async () => {
    const view = render(<FilePreviewAppWindow {...props} instanceKey="a" />);
    await screen.findByText('a.txt');
    const button = (name: string) => screen.getByRole('button', { name: 'filePreview.' + name });
    await waitFor(() => expect(button('openExternal')).toBeEnabled());
    get.mockResolvedValueOnce({ ok: true, value: null });
    view.rerender(<FilePreviewAppWindow {...props} instanceKey="/folder/b" />);
    await screen.findByRole('alert');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(save).not.toHaveBeenCalled();
    expect(button('openExternal')).toBeDisabled();
    expect(button('showInFolder')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'common:reload' }));
    expect(await screen.findByText('b.txt')).toHaveAttribute('data-scope', props.windowId);
    await waitFor(() => expect(button('openExternal')).toBeEnabled());
    fireEvent.click(button('openExternal'));
    expect(open).toHaveBeenCalledWith('/blob/b');
  });

  it('clears print mode on afterprint and when a printing reader unmounts', async () => {
    const view = render(<FilePreviewAppWindow {...props} instanceKey="a" />);
    await screen.findByText('a.txt');
    const root = view.container.querySelector('[data-file-preview-root]')!;
    const print = () => fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
    print();
    expect(root).toHaveAttribute('data-file-preview-printing');
    fireEvent(window, new Event('afterprint'));
    expect(root).not.toHaveAttribute('data-file-preview-printing');
    print();
    expect(root).toHaveAttribute('data-file-preview-printing');
    view.unmount();
    expect(root).not.toHaveAttribute('data-file-preview-printing');
  });

  it('serializes embedded and keyboard actions and releases the lock after a failure', async () => {
    render(<FilePreviewAppWindow {...props} instanceKey="a" />);
    await screen.findByText('a.txt');
    const root = document.querySelector('[data-file-preview-root]')!;
    save.mockRejectedValueOnce(new Error('save failed'));
    act(() => {
      root.dispatchEvent(new CustomEvent('file-preview-shell-action', { detail: { action: 'save' } }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    });
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', 'save failed'));
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe('Quick Look', () => {
  it('keeps Tab inside, honors normalized toggles and can reopen after dismissal', async () => {
    render(<QuickLookHost />);
    act(() => requestQuickLook('/folder/a'));
    await screen.findByRole('dialog', { name: 'a.txt' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'filePreview.quickLookClose' })).toHaveFocus();
    act(() => requestQuickLook('a', { toggle: false }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => requestQuickLook('a'));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => requestQuickLook('a'));
    await screen.findByRole('dialog', { name: 'a.txt' });
    fireEvent.pointerDown(document.querySelector('.wb-quick-look-backdrop')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the dialog open on key repeat and IME composition, then returns focus after switching', async () => {
    render(<><button>desktop</button><QuickLookHost /></>);
    const opener = screen.getByText('desktop');
    opener.focus();
    act(() => requestQuickLook('a'));
    await screen.findByRole('dialog', { name: 'a.txt' });
    fireEvent.keyDown(document.activeElement!, { key: ' ', repeat: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', isComposing: true });
    expect(screen.queryByRole('dialog')).not.toBeNull();
    act(() => requestQuickLook('b'));
    await screen.findByRole('dialog', { name: 'b.txt' });
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('does not let Quick Look shortcuts save the file in the background', async () => {
    render(<><FilePreviewAppWindow {...props} instanceKey="a" /><QuickLookHost /></>);
    await screen.findByText('a.txt');
    act(() => requestQuickLook('b'));
    await screen.findByRole('dialog', { name: 'b.txt' });
    fireEvent.keyDown(document.activeElement!, { key: 's', ctrlKey: true });
    expect(save).not.toHaveBeenCalled();
    act(() => closeQuickLook());
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(save).toHaveBeenCalledTimes(1);
  });
});
