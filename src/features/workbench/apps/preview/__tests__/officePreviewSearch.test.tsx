import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OfficeEditor from '@/features/learning-hub/apps/views/office/OfficeEditor';
import type { OfficeClient, OfficeState } from '@/features/learning-hub/apps/views/office/officeClient';
import FilePreviewAppWindow, { findTextRanges } from '../FilePreviewAppWindow';

vi.mock('@/features/learning-hub/apps/UnifiedAppPanel', () => ({
  default: () => <OfficeEditor kind="pptx" fileName="slides.pptx" resourceId="slides" previewType="pptx"
    client={client as unknown as OfficeClient} base64Content="raw" showToolbar={false} zoomScale={1} fontScale={1}
    onZoomChange={vi.fn()} onFontChange={vi.fn()} onFontReset={vi.fn()} onZoomReset={vi.fn()} onFallback={vi.fn()}
    lightweight={<div data-rich-document-preview="pptx"><div role="region" aria-busy="false">
      <div className="pptx-preview-slide-wrapper"><p>Orion</p></div>
      <div className="pptx-preview-slide-wrapper"><p>借阅<b>率</b></p><p>借阅率</p></div>
    </div></div>} />,
}));
vi.mock('@/features/learning-hub/apps/views/office/OfficeViewport', () => ({
  OfficeViewport: ({ part }: { part: number }) => <canvas data-testid="native" data-part={part} />,
}));
vi.mock('@/features/learning-hub/apps/views/office/OfficeParts', () => ({ OfficeParts: () => null }));
vi.mock('@/features/learning-hub/apps/views/office/OfficeSelectionActions', () => ({ OfficeSelectionActions: () => null }));
vi.mock('@/features/learning-hub/apps/views/office/OfficePresentation', () => ({ OfficePresentation: () => null }));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({
  useReferenceToChat: () => ({ canReferenceToChat: () => true, referenceToChat: vi.fn() }),
}));
vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => ({ anchors: { registerAnchorRevealHandler: () => vi.fn() } }),
}));
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

const state: OfficeState = {
  info: { documentType: 'presentation', width: 100, height: 80, part: 0, rectangles: '',
    parts: [{ index: 0, name: 'A' }, { index: 1, name: 'B' }] },
  selection: '', events: [], revision: 0,
};
const subscribers = new Set<(value: OfficeState) => void>();
const client = {
  state, dirty: false,
  subscribe(listener: (value: OfficeState) => void) {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  },
  setPart: vi.fn(async (part: number) => {
    for (const listener of subscribers) listener({ ...state, info: { ...state.info, part } });
  }),
};

function preview() {
  return render(<FilePreviewAppWindow instanceKey="slides" windowId="preview" isActive isVisible
    launchPayload={undefined} onTitleChange={vi.fn()} requestClose={vi.fn()} />);
}
function find(text: string) {
  if (!screen.queryByRole('searchbox')) fireEvent.click(screen.getByRole('button', { name: 'filePreview.search' }));
  const field = screen.getByRole('searchbox');
  fireEvent.change(field, { target: { value: text } });
  return field;
}

beforeEach(() => {
  client.setPart.mockClear();
  localStorage.removeItem('office-reader:file:slides:pptx');
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
});

describe('Office document search', () => {
  it('joins inline Word runs without crossing paragraphs or including the page label', () => {
    const root = document.createElement('div');
    root.dataset.richDocumentPreview = 'docx';
    root.innerHTML = '<div class="docx-content-wrapper"><p>临<b>界</b>速度</p><p>临界</p><p>速度</p></div><span>临界速度</span>';
    expect(findTextRanges(root, '临界速度').map(range => range.toString())).toEqual(['临界速度']);
  });

  it('moves to the matching slide, navigates both hits and restores it on reopening', async () => {
    const view = preview();
    const canvas = screen.getByTestId('native');
    const input = find('借阅率');
    await waitFor(() => expect(screen.getByText('1/2')).toBeVisible());
    await waitFor(() => expect(canvas).toHaveAttribute('data-part', '1'));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('2/2')).toBeVisible();
    find('absent');
    expect(await screen.findByText('filePreview.noMatches')).toBeVisible();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByTestId('native')).toBe(canvas);
    expect(canvas).toBeVisible();
    view.unmount();
    preview();
    await waitFor(() => expect(screen.getByTestId('native')).toHaveAttribute('data-part', '1'));
    find('orion');
    await waitFor(() => expect(screen.getByText('1/1')).toBeVisible());
    await waitFor(() => expect(screen.getByTestId('native')).toHaveAttribute('data-part', '0'));
  });

  it('leaves the live editor mounted on its own slide and explains the search scope', async () => {
    preview();
    const canvas = screen.getByTestId('native');
    fireEvent.click(screen.getByRole('button', { name: 'officeEditor.edit' }));
    const input = find('借阅率');
    await waitFor(() => expect(screen.getByText('1/2')).toBeVisible());
    expect(screen.getByText('officeEditor.findOriginalEdits')).toBeVisible();
    expect(client.setPart).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByTestId('native')).toBe(canvas);
    expect(screen.getByRole('button', { name: 'officeEditor.finish' })).toBeVisible();
  });
});
