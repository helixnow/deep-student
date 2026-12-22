import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { addTypedEventListener } from '@/events';
import { ContextRefsDisplay } from '../ContextRefsDisplay';
import { ContextRefChips } from '../input-bar/ContextRefChips';
import { MarkdownRenderer } from '../renderers/MarkdownRenderer';

const selection = {
  typeId: 'selection',
  resourceId: 'res_photosynthesis',
  hash: 'hash',
  displayName: 'photosynthesis.pdf 第 17 页',
};

describe('selection and PDF source controls', () => {
  it('previews a draft separately from removing it', () => {
    const onRemove = vi.fn();
    const preview = vi.fn();
    const offPreview = addTypedEventListener('context-ref:preview', (_detail, event) => preview(event), undefined, 'document');
    try {
      const view = render(<ContextRefChips refs={[selection]} onRemove={onRemove} onClearAll={vi.fn()} />);
      fireEvent.click(view.getByText('第 17 页'));
      expect(preview).toHaveBeenCalledWith(expect.objectContaining({
        detail: expect.objectContaining({ resourceId: selection.resourceId, typeId: 'selection' }),
      }));
      expect(onRemove).not.toHaveBeenCalled();
      fireEvent.click(view.getAllByRole('button')[1]);
      expect(onRemove).toHaveBeenCalledWith(selection.resourceId);
      expect(preview).toHaveBeenCalledTimes(1);
    } finally {
      offPreview();
    }
  });

  it.each(['第 17 页', 'p. 17-18', '第 2,4-5 页', 'p. 2,4-5', '第 3 章', 'slide 12'])('keeps %s separate from the ellipsized source after sending', (position) => {
    const name = 'Photosynthesis - lecture notes on light-dependent reactions.pdf';
    const ref = { ...selection, displayName: name + ' ' + position };
    const open = vi.fn();
    const view = render(<ContextRefsDisplay contextSnapshot={{ userRefs: [ref], retrievalRefs: [] }} onPreview={open} />);
    expect(view.getByText(name).classList.contains('truncate')).toBe(true);
    const locator = view.getByText(position);
    expect(locator.classList.contains('shrink-0')).toBe(true);
    fireEvent.click(locator);
    expect(open).toHaveBeenCalledWith(ref);
  });

  it('provides a focusable PDF citation button and delegates activation once', () => {
    const open = vi.fn();
    const offOpen = addTypedEventListener('pdf-ref:open', (_detail, event) => open(event), undefined, 'document');
    try {
      const view = render(<MarkdownRenderer content="NADPH [PDF@file_lecture:17]" enableCitations />);
      const button = view.getByRole('button', { name: /17/ });
      expect(button.tabIndex).toBe(0);
      fireEvent.click(button);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(expect.objectContaining({
        detail: expect.objectContaining({ sourceId: 'file_lecture', pageNumber: 17 }),
      }));
    } finally {
      offOpen();
    }
  });
});
