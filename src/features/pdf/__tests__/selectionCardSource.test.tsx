import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { parseSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { PdfSelectionActions } from '../components/PdfSelectionActions';

const { generate, text } = vi.hoisted(() => ({
  generate: vi.fn(), text: 'A selection on page three',
}));

vi.mock('@/features/chat/services/selectionCardGeneration', () => ({ generateCardsFromSelection: generate }));
vi.mock('@/shared/notes', () => ({ useSaveAsNoteFlow: () => ({}), SaveAsNoteFolderPicker: () => null }));
vi.mock('@/shared/selection', () => ({
  useTextSelection: () => ({ selectedText: text, isVisible: true, clear: () => window.getSelection()?.removeAllRanges() }),
  SelectionToolbar: ({ onMakeCards, onClear }: { onMakeCards: (value: string) => void; onClear: () => void }) =>
    <button onClick={() => { onMakeCards(text); onClear(); }}>Cards</button>,
}));

it('captures the live PDF rectangle before the toolbar clears the selection', async () => {
  const ref = React.createRef<HTMLDivElement>();
  render(<div ref={ref}>
    <div data-page-number="3">{text}</div>
    <PdfSelectionActions containerRef={ref} enabled isMobileLike={false}
      documentTitle="Lesson" selectionSourceId="file_lecture" />
  </div>);
  const page = screen.getByText(text);
  page.getBoundingClientRect = () => new DOMRect(0, 0, 500, 1000);
  const range = document.createRange();
  range.selectNodeContents(page);
  range.getClientRects = () => [new DOMRect(50, 600, 150, 50)] as unknown as DOMRectList;
  window.getSelection()!.addRange(range);
  fireEvent.click(screen.getByText('Cards'));
  expect(window.getSelection()!.rangeCount).toBe(0);
  await waitFor(() => expect(generate).toHaveBeenCalledOnce());
  const { sourceRef } = generate.mock.calls[0][0];
  expect(sourceRef).toMatchObject({ kind: 'resource', id: 'file_lecture', page: 3, quote: text });
  expect(parseSemanticAnchor(sourceRef.anchorUri)).toMatchObject({
    kind: 'pdf', resourceId: 'file_lecture', page: 3, rect: { x: 0.1, y: 0.6, w: 0.3, h: 0.05 },
  });
});
