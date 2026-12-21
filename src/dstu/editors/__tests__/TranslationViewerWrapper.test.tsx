import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TranslationViewerWrapper } from '../TranslationViewerWrapper';

const mocks = vi.hoisted(() => ({
  getContent: vi.fn(),
  get: vi.fn(),
  copy: vi.fn(),
  notify: vi.fn(),
}));
vi.mock('@/dstu/api', () => ({ dstu: mocks }));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: mocks.copy }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));
vi.mock('react-i18next', async (original) => {
  const t = (key: string) => key;
  return { ...(await original<typeof import('react-i18next')>()), useTranslation: () => ({ t }) };
});

describe('translation reader', () => {
  it('does not revive a removed glossary or style from node metadata for v2, but keeps v1 fallback', async () => {
    mocks.get.mockResolvedValue({ ok: true, value: { name: 'Fixture', metadata: {
      glossary: [['term', '术语']], formality: 'formal', domain: 'medical',
    } } });
    const body = { source: 'Term', translated: '术语' };
    mocks.getContent.mockResolvedValueOnce({ ok: true, value: JSON.stringify({ ...body, meta: { schemaVersion: 2 } }) })
      .mockResolvedValueOnce({ ok: true, value: JSON.stringify(body) });
    const view = render(<TranslationViewerWrapper path="/tr_test" />);
    expect(await screen.findByText('术语')).toBeInTheDocument();
    expect(screen.queryByText('translation:viewer.meta_glossary')).toBeNull();
    expect(screen.queryByText('translation:prompt_editor.formality_formal')).toBeNull();
    view.rerender(<TranslationViewerWrapper path="/tr_legacy" />);
    expect(await screen.findByText('translation:viewer.meta_glossary')).toBeInTheDocument();
    expect(screen.getByText('translation:prompt_editor.formality_formal')).toBeInTheDocument();
  });

  it('reports a failed copy and keeps the full target available for retry', async () => {
    mocks.get.mockResolvedValue({ ok: false });
    const text = '尾部🎯\n\n完整译文';
    mocks.getContent.mockResolvedValueOnce({ ok: true, value: JSON.stringify({ translated: text }) });
    mocks.copy.mockRejectedValueOnce(new Error('clipboard unavailable')).mockResolvedValueOnce(true);
    render(<TranslationViewerWrapper path="/tr_clipboard" />);
    const copy = await screen.findByRole('button', { name: 'translation:popover.copy_translation' });
    await act(async () => { fireEvent.click(copy); });
    expect(mocks.notify).toHaveBeenCalledWith('error', 'translation:errors.copy_failed');
    await act(async () => { fireEvent.click(copy); });
    expect(mocks.copy).toHaveBeenLastCalledWith(text);
    expect(copy).toHaveAccessibleName('translation:popover.copied');
  });
});
