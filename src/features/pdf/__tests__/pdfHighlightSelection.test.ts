import { describe, expect, it } from 'vitest';
import { capturePdfHighlightSelection } from '../pdfHighlightSelection';

function page(root: HTMLElement, number: number, content: string) {
  const wrapper = root.appendChild(document.createElement('div'));
  wrapper.className = 'ds-pdf__page-wrapper';
  wrapper.dataset.pageNumber = String(number);
  wrapper.getBoundingClientRect = () => new DOMRect(20, number * 400, 200, 320);
  const layer = wrapper.appendChild(document.createElement('div'));
  layer.className = 'textLayer';
  layer.innerHTML = content;
  return layer;
}

describe('PDF text layer selection', () => {
  it('preserves PDF.js line breaks across pages without copying page controls or duplicate glyph boxes', () => {
    const root = document.createElement('div');
    const a = page(root, 1, '<span>not selected: final</span><br role="presentation"><span>line</span>');
    a.parentElement!.appendChild(document.createElement('button')).textContent = 'Select page';
    const b = page(root, 2, '<span>trans-</span><br role="presentation"><span>former tail</span>');
    const range = document.createRange();
    const start = a.firstChild!.firstChild!;
    range.setStart(start, 'not selected: '.length);
    range.setEnd(b.lastChild!.firstChild!, 6);
    const clone = range.cloneRange.bind(range);
    range.cloneRange = () => {
      const part = clone();
      // The browser measures the range after it is clipped to a page.
      part.getClientRects = () => {
        const top = part.intersectsNode(start) ? 400 : 800;
        const line = new DOMRect(0, top + 16, 60, 16);
        return [line, line, new DOMRect(30, top + 32, 80, 16)] as unknown as DOMRectList;
      };
      return part;
    };
    const result = capturePdfHighlightSelection(root, range, range.toString(), 0);
    expect(result?.fragments.map(x => x.text)).toEqual(['final line', 'transformer']);
    expect(result?.text).toBe('final line transformer');
    expect(result?.fragments.map(x => x.pageIndex)).toEqual([1, 2]);
    for (const part of result!.fragments) {
      expect(part.rects).toEqual([
        { x: 0, y: 0.05, width: 0.2, height: 0.05 },
        { x: 0.05, y: 0.1, width: 0.4, height: 0.05 },
      ]);
    }
  });

  it('does not create a highlight from a label outside the PDF text layer', () => {
    const root = document.createElement('div');
    const layer = page(root, 1, '<span>Body</span>');
    const button = layer.parentElement!.appendChild(document.createElement('button'));
    button.textContent = 'Select page';
    const range = document.createRange();
    range.selectNodeContents(button.firstChild!);
    range.getClientRects = () => [new DOMRect(30, 410, 40, 20)] as unknown as DOMRectList;
    expect(capturePdfHighlightSelection(root, range, range.toString(), 0)).toBeNull();
  });
});
