import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  activatePdfPageRefSession,
  getPdfPageRefTargetSession,
  type PdfPageRefTarget,
} from '../pdfPageRefRouting';
import { usePdfPageRefs } from '../usePdfPageRefs';

function select(target: PdfPageRefTarget, pages: number[]) {
  document.dispatchEvent(new CustomEvent('pdf-page-refs:update', {
    detail: { ...target, sourceName: 'Notes.pdf', pages },
  }));
}

function deliverText(target: PdfPageRefTarget, page: number, text: string) {
  document.dispatchEvent(new CustomEvent('pdf-page-refs:content', {
    detail: { ...target, numPages: 6, pageTexts: [{ page, text }] },
  }));
}

describe('PDF page references by conversation', () => {
  it('chooses the sole composer and remembers the most recently active mounted session', () => {
    const main = renderHook(() => usePdfPageRefs('main'));
    expect(getPdfPageRefTargetSession()).toBe('main');
    const independent = renderHook(() => usePdfPageRefs('independent'));
    expect(getPdfPageRefTargetSession()).toBeUndefined();

    activatePdfPageRefSession('main');
    activatePdfPageRefSession('independent');
    expect(getPdfPageRefTargetSession()).toBe('independent');
    independent.unmount();
    expect(getPdfPageRefTargetSession()).toBe('main');
    main.unmount();
    expect(getPdfPageRefTargetSession()).toBeUndefined();
  });

  it('isolates delayed text, page removal and clearing even for two previews of the same PDF', () => {
    const main = renderHook(() => usePdfPageRefs('main'));
    const independent = renderHook(() => usePdfPageRefs('independent'));
    activatePdfPageRefSession('independent');
    const first = { targetSessionId: getPdfPageRefTargetSession()!, sourceId: 'file_notes', selectionId: 'first' };

    act(() => select(first, [2, 4]));
    activatePdfPageRefSession('main');
    act(() => deliverText(first, 2, 'Page two in the independent draft'));
    expect(main.result.current.getSelectedPagesContext?.()).toBeNull();
    expect(independent.result.current.buildRefTags()).toBe('[PDF@file_notes:2][PDF@file_notes:4]');

    const second = { ...first, targetSessionId: 'main', selectionId: 'second' };
    act(() => {
      select(second, [2]);
      deliverText(second, 2, 'Page two in the main draft');
      deliverText({ ...first, targetSessionId: 'main' }, 2, 'Late text from a different selection');
      document.dispatchEvent(new CustomEvent('pdf-page-refs:content', {
        detail: { sourceId: first.sourceId, pageTexts: [{ page: 2, text: 'Unaddressed text' }] },
      }));
    });
    expect(main.result.current.getSelectedPagesContext?.()?.text).toContain('Page two in the main draft');
    expect(independent.result.current.getSelectedPagesContext?.()?.text).toContain('Page two in the independent draft');

    act(() => independent.result.current.removePageRef(2));
    expect(independent.result.current.getSelectedPagesContext?.()?.text).not.toContain('independent draft');
    expect(main.result.current.buildRefTags()).toBe('[PDF@file_notes:2]');
    act(() => independent.result.current.clearPageRefs());
    expect(independent.result.current.hasPageRefs).toBe(false);
    expect(main.result.current.getSelectedPagesContext?.()?.text).toContain('Page two in the main draft');
  });

  it('drops a previous conversation selection on session change and ignores extraction after clearing', () => {
    const composer = renderHook(({ id }) => usePdfPageRefs(id), { initialProps: { id: 'old' } });
    const target = { targetSessionId: 'old', sourceId: 'file_notes', selectionId: 'first' };
    act(() => select(target, [1]));
    composer.rerender({ id: 'new' });
    act(() => deliverText(target, 1, 'Previous conversation'));
    expect(composer.result.current.getSelectedPagesContext?.()).toBeNull();
    composer.rerender({ id: 'old' });
    expect(composer.result.current.hasPageRefs).toBe(false);
  });
});
