import React from 'react';
import { EditorView, keymap } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { subscribePreviewSelection } from '@/events/filePreviewSelection';
import { findCodeMatches, type CodeSearchRequest } from '../codePreviewSearch.worker';
import { TextFilePreview } from '../TextFilePreview';
import { readCodeSelection } from '../TextFilePreviewSelection';
import { useTextSelection } from '@/shared/selection/useTextSelection';

const copy = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: copy }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/shared/notes/useSaveAsNoteFlow', () => ({
  useSaveAsNoteFlow: () => ({ start: vi.fn(), pickerProps: {} }),
  SaveAsNoteFolderPicker: () => null,
}));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

const workers: TestWorker[] = [];
class TestWorker {
  constructor() { workers.push(this); }
  terminate = vi.fn();
  postMessage = vi.fn<(request: CodeSearchRequest) => void>();
  onmessage!: (event: { data: ReturnType<typeof findCodeMatches> }) => void;
  finish() {
    this.onmessage({ data: findCodeMatches(this.postMessage.mock.calls[0][0]) });
  }
}

beforeEach(() => {
  vi.stubGlobal('Worker', TestWorker);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  workers.length = 0;
});

async function getView() {
  const content = await screen.findByLabelText('codePreview.label');
  return EditorView.findFromDOM(content)!;
}

describe('code document search', () => {
  it('counts disjoint literal and regex matches beyond the visible range, skipping zero-width results', () => {
    const content = 'aaaa\r\n'.repeat(12_000);
    const find = (pattern: string, regexp = false) => findCodeMatches({ content, pattern, regexp });
    const all = find('AA');
    if (!('hits' in all)) throw new Error(all.error);
    expect(all.hits.length / 2).toBe(24_000);
    expect([...all.hits.slice(-4)]).toEqual([59_995, 59_997, 59_997, 59_999]);
    const regex = find('aaa', true);
    expect('hits' in regex && regex.hits.length / 2).toBe(12_000);
    expect(find('(?=a)', true)).toEqual({ hits: new Uint32Array() });
    expect(find('[', true)).toEqual({ error: 'invalidRegexp' });
    expect(findCodeMatches({ pattern: '[a+b]', content: '📝\r[a+b]', regexp: false }))
      .toEqual({ hits: new Uint32Array([3, 8]) });
  });

  it('keeps the complete document read-only, including across virtual line boundaries', async () => {
    const text = 'const a = 1;\n'.repeat(40_000) + 'end';
    const { container, unmount } = render(<TextFilePreview fileName="example.ts" content={text} />);
    const view = await getView();
    await waitFor(() => expect(container.querySelector('.cm-line span')).toBeTruthy());
    expect(view.state.readOnly).toBe(true);
    expect(view.state.facet(keymap)).toHaveLength(0);
    expect(view.contentDOM).toHaveAttribute('contenteditable', 'false');
    expect(view.state.doc.length).toBe(text.length);
    expect(container.querySelectorAll('.cm-line').length).toBeLessThan(200);
    const receive = vi.fn();
    const stop = subscribePreviewSelection(container, receive);
    act(() => view.dispatch({ changes: { from: 0, to: 1, insert: 'x' } }));
    expect(view.state.doc.toString()).toBe(text);
    act(() => view.dispatch({ selection: { anchor: view.state.doc.line(40_000).from, head: text.length } }));
    expect(receive).toHaveBeenLastCalledWith({ selectedText: 'const a = 1;\nend', locator: 'lines:40000-40001' });
    unmount();
    expect(receive).toHaveBeenLastCalledWith({});
    stop();
  });

  it('uses the model for floating actions even when the DOM selection omits the middle rows', async () => {
    const text = Array.from({ length: 125 }, (_, i) => 'export const unit' + i + ' = "example";').join('\n') + '\n// ~~~';
    const read = (range: Range) => readCodeSelection(range, 'file-id', 'example.ts');
    let snapshot: ReturnType<typeof read>;
    function Preview() {
      const ref = React.useRef<HTMLDivElement>(null);
      const selection = useTextSelection(ref, read);
      snapshot = selection.details;
      return <div ref={ref}><TextFilePreview fileName="example.ts" content={text} /></div>;
    }
    const createRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => Object.assign(createRange(), {
      getClientRects: () => [], getBoundingClientRect: () => new DOMRect(10, 10, 120, 20),
    }));
    render(<Preview />);
    const view = await getView();
    fireEvent.keyDown(view.contentDOM, { key: 'a', ctrlKey: true });
    const range = document.createRange();
    range.selectNodeContents(view.contentDOM);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(range.toString()).not.toContain('unit87');
    fireEvent.mouseUp(view.contentDOM);
    await waitFor(() => expect(snapshot?.text).toBe(text));
    expect(snapshot?.source).toEqual({ kind: 'document', sourceId: 'file-id', title: 'example.ts', locator: 'lines:1-126' });
    expect(snapshot?.note.origin).toMatchObject({ resourceId: 'file-id', locator: 'lines:1-126' });
    expect(snapshot?.note.content).toContain('~~~~\n' + text + '\n~~~~');
    fireEvent.keyDown(view.contentDOM, { key: 'Escape' });
    expect(view.state.selection.main.empty).toBe(true);
    expect(snapshot).toBeUndefined();
  });

  it('routes find and line shortcuts, skips composition, wraps in both directions and clears references on navigation', async () => {
    const { container } = render(<TextFilePreview fileName="code.ts" content={'aa\r\nbb\r\naa'} />);
    const view = await getView();
    const receive = vi.fn();
    const stop = subscribePreviewSelection(container, receive);
    act(() => view.dispatch({ selection: { anchor: 3, head: 5 } }));
    expect(receive).toHaveBeenLastCalledWith({ selectedText: 'bb', locator: 'line:2' });
    fireEvent.keyDown(view.contentDOM, { key: 'f', metaKey: true });
    const input = screen.getByRole('searchbox');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'aa' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(workers).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    act(() => workers[0].finish());
    expect(screen.getByText('2 / 2')).toBeTruthy();
    expect(view.state.selection.main.head).toBe(6);
    expect(receive).toHaveBeenLastCalledWith({});
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('1 / 2')).toBeTruthy();
    expect(view.state.selection.main.head).toBe(0);
    expect(workers).toHaveLength(1);
    fireEvent.keyDown(input, { key: 'g', ctrlKey: true });
    const line = screen.getByLabelText('codePreview.line');
    expect(line).toHaveFocus();
    fireEvent.change(line, { target: { value: '4' } });
    fireEvent.keyDown(line, { key: 'Enter' });
    expect(screen.getByText('codePreview.invalidLine')).toBeTruthy();
    expect(view.state.selection.main.head).toBe(0);
    fireEvent.change(line, { target: { value: '2' } });
    fireEvent.click(screen.getByText('codePreview.go'));
    expect(view.state.selection.main.head).toBe(3);
    stop();
  });

  it('discards stale search replies, times out and cancels on content changes and unmount', async () => {
    const { rerender, unmount } = render(<TextFilePreview fileName="code.js" content="old" />);
    await getView();
    vi.useFakeTimers();
    const input = screen.getByRole('searchbox');
    const start = (value: string) => {
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: 'Enter' });
    };
    start('old');
    start('other');
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    act(() => workers[0].finish());
    expect(screen.queryByText('1 / 1')).toBeNull();
    act(() => vi.advanceTimersByTime(2_001));
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    expect(screen.getByText('codePreview.failed')).toBeTruthy();
    start('old');
    rerender(<TextFilePreview fileName="code.js" content="replacement" />);
    expect(workers[2].terminate).toHaveBeenCalledOnce();
    start('new');
    unmount();
    expect(workers[3].terminate).toHaveBeenCalledOnce();
  });

  it.each([
    ['example.bat', 'rem <img src=x>'],
    ['example.graphql', '# <img src=x>'],
  ])('colors %s without rendering user markup or installing edit keymaps', async (fileName, content) => {
    render(<TextFilePreview fileName={fileName} content={content} />);
    const view = await getView();
    await waitFor(() => expect(view.contentDOM.querySelector('.token.comment')).toHaveTextContent(content));
    expect(view.contentDOM.querySelector('img')).toBeNull();
    expect(view.state.facet(keymap)).toHaveLength(0);
  });

  it('formats small JSON without changing the original copy or the plain-text fallback', async () => {
    const raw = '{"id":1}';
    const { rerender } = render(<TextFilePreview fileName="item.json" content={raw} />);
    expect((await getView()).state.doc.toString()).toBe(JSON.stringify(JSON.parse(raw), null, 2));
    fireEvent.click(screen.getByRole('button', { name: 'learningHub:filePreview.copy' }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith(raw));
    rerender(<TextFilePreview fileName="item.txt" content={raw} />);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByText(raw).tagName).toBe('PRE');
  });
});
