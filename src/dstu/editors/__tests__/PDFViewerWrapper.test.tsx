import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFViewerWrapper } from '../PDFViewerWrapper';

const { get, notify } = vi.hoisted(() => ({ get: vi.fn(), notify: vi.fn() }));
vi.mock('@/dstu/api', () => ({ dstu: { get } }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/features/learning-hub/apps/views/TextbookContentView', () => ({
  default: ({ node }: { node: { id: string } }) => <div>{node.id}</div>,
}));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

const success = (id: string) => ({ ok: true, value: { id } });

describe('PDF editor switching and retry', () => {
  afterEach(() => {
    cleanup();
    get.mockReset();
    notify.mockClear();
  });

  it.each([success('tb_first'), { ok: false, error: { toUserMessage: () => 'old error' } }])(
    'ignores a delayed read for the previous path (%j)', async result => {
      let finish!: (value: unknown) => void;
      get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(success('tb_second'));
      const { rerender } = render(<PDFViewerWrapper path="/tb_first" />);
      rerender(<PDFViewerWrapper path="/tb_second" />);
      await screen.findByText('tb_second');
      await act(async () => { finish(result); });
      expect(screen.getByText('tb_second')).toBeInTheDocument();
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it('rejects an empty path without waiting and retries loading the new path', async () => {
    get.mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'offline' } })
      .mockResolvedValueOnce(success('tb_retry'));
    const { rerender } = render(<PDFViewerWrapper path="" />);
    expect(screen.getByText('textbook:errors.noFile')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
    rerender(<PDFViewerWrapper path="/tb_retry" />);
    await screen.findByText('offline');
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.retry' }));
    await screen.findByText('tb_retry');
    expect(get.mock.calls).toEqual([['/tb_retry'], ['/tb_retry']]);
  });

  it('surfaces a rejected load and allows retry', async () => {
    get.mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce(success('tb_retry'));
    render(<PDFViewerWrapper path="/tb_retry" />);
    await screen.findByText('read failed');
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.retry' }));
    await screen.findByText('tb_retry');
  });
});
