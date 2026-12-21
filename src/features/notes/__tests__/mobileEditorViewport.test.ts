import { afterEach, describe, expect, it, vi } from 'vitest';
import { advanceToolbarScroll, revealMobileSelection } from '../useMobileEditorViewport';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('mobile editing viewport', () => {
  it.each([[10, 4], [20, 4], [20, 5], [1, 1]])('uses physical travel at %i/%i px per event', (down, up) => {
    const state = { top: 0, travel: 0 };
    let hidden = false;
    const move = (delta: number) => {
      hidden = advanceToolbarScroll(state, {
        scrollTop: state.top + delta, scrollHeight: 1200, clientHeight: 400,
      }) ?? hidden;
    };
    for (let i = 0; i < 120; i += down) move(down);
    expect(hidden).toBe(true);
    for (let i = 0; i < 60; i += up) move(-up);
    expect(hidden).toBe(false);
  });

  it('uses an empty line box when native caret rectangles are missing', () => {
    const viewport = document.body.appendChild(document.createElement('div'));
    const bar = document.body.appendChild(document.createElement('div'));
    const field = viewport.appendChild(document.createElement('div'));
    field.setAttribute('contenteditable', 'true');
    const line = field.appendChild(document.createElement('p'));
    line.appendChild(document.createElement('br'));
    field.focus();
    window.getSelection()!.collapse(line, 0);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 56, 320, 204));
    vi.spyOn(bar, 'offsetHeight', 'get').mockReturnValue(151);
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 109, 320, 151));
    vi.spyOn(line, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 171, 320, 24));
    const range = document.createRange();
    range.getBoundingClientRect = () => new DOMRect();
    window.getSelection()!.getRangeAt(0).getClientRects = () => [] as unknown as DOMRectList;
    vi.spyOn(document, 'createRange').mockReturnValue(range);
    revealMobileSelection(viewport, bar);
    expect(viewport.scrollTop).toBe(90);
  });

  it.each([false, true])('keeps the moving end of a tall selection visible, backwards=%s', backwards => {
    const viewport = document.body.appendChild(document.createElement('div'));
    const bar = document.body.appendChild(document.createElement('div'));
    const field = viewport.appendChild(document.createElement('div'));
    field.setAttribute('contenteditable', 'true');
    field.textContent = 'a very long selection';
    field.focus();
    const text = field.firstChild!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(text, backwards ? 18 : 1, text, backwards ? 1 : 18);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 500));
    vi.spyOn(bar, 'offsetHeight', 'get').mockReturnValue(298);
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 202, 390, 298));
    const range = document.createRange();
    range.getBoundingClientRect = () => new DOMRect(0, range.startOffset === 1 ? -42 : 402, 0, 20);
    vi.spyOn(document, 'createRange').mockReturnValue(range);
    viewport.scrollTop = 110;
    revealMobileSelection(viewport, bar);
    expect(viewport.scrollTop).toBe(backwards ? 64 : 334);
    expect(selection.isCollapsed).toBe(false);
    expect(selection.focusOffset).toBe(backwards ? 1 : 18);
  });
});
