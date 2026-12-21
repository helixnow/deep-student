import { afterEach, describe, expect, it, vi } from 'vitest';
import { scrollSelectionIntoEditorViewport } from '../scrollSelectionIntoEditorViewport';

describe('scrollSelectionIntoEditorViewport', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('scrolls only the nearest editor viewport', () => {
    const viewport = document.createElement('div');
    viewport.setAttribute('data-overlayscrollbars-viewport', '');
    const editor = document.createElement('div');
    viewport.append(editor);
    document.body.append(viewport);
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 1000 },
    });
    viewport.scrollTop = 100;
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, top: 0, bottom: 200, left: 0, right: 400, width: 400, height: 200,
      toJSON: () => ({}),
    });

    const handled = scrollSelectionIntoEditorViewport({
      dom: editor,
      state: { selection: { head: 5 } },
      coordsAtPos: () => ({ top: 210, bottom: 230, left: 20, right: 21 }),
    });

    expect(handled).toBe(true);
    expect(viewport.scrollTop).toBe(142);
  });

  it('reveals both edges of a backwards block range above the mobile toolbar', () => {
    const viewport = document.body.appendChild(document.createElement('div'));
    viewport.className = 'scroll-area--native';
    const editor = viewport.appendChild(document.createElement('div'));
    editor.className = 'ProseMirror ds-block-selecting';
    const toolbar = document.body.appendChild(document.createElement('div'));
    toolbar.className = 'mobile-editor-toolbar';
    Object.defineProperties(viewport, {
      clientHeight: { value: 600 }, scrollHeight: { value: 2400 },
    });
    viewport.scrollTop = 188;
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 56, 390, 600));
    vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 443, 390, 57));
    const first = editor.appendChild(document.createElement('p'));
    const last = editor.appendChild(document.createElement('p'));
    vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 431, 390, 24));
    vi.spyOn(last, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 537, 390, 24));
    const nodeDOM = vi.fn((pos: number) => pos === 2 ? first : last);
    scrollSelectionIntoEditorViewport({
      dom: editor,
      state: { selection: { head: 2, from: 2, to: 22, $to: { nodeBefore: { nodeSize: 5 } } } },
      nodeDOM,
      coordsAtPos: () => { throw new Error('A structural boundary is not a text caret'); },
    });
    expect(nodeDOM.mock.calls).toEqual([[2], [17]]);
    expect(viewport.scrollTop).toBe(318);
  });

  it('lets ProseMirror use its fallback when no editor viewport exists', () => {
    const editor = document.createElement('div');
    expect(scrollSelectionIntoEditorViewport({
      dom: editor,
      state: { selection: { head: 0 } },
      coordsAtPos: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
    })).toBe(false);
  });
});
