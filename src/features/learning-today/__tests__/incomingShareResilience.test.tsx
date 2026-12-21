import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  stageIncomingFileMock,
  retryIncomingShareMock,
  finishIncomingShareMock,
  dstuGetMock,
  dstuDeleteMock,
} = vi.hoisted(() => ({
  stageIncomingFileMock: vi.fn(),
  retryIncomingShareMock: vi.fn(),
  finishIncomingShareMock: vi.fn(async () => {}),
  dstuGetMock: vi.fn(),
  dstuDeleteMock: vi.fn(async (_path: string) => ({ ok: true, value: undefined })),
}));

vi.mock('@/dstu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/dstu')>();
  return {
    ...actual,
    dstu: {
      ...actual.dstu,
      get: dstuGetMock,
      delete: dstuDeleteMock,
    },
  };
});

vi.mock('../../../../mobile/src/shell/android-native', () => ({
  stageIncomingFile: stageIncomingFileMock,
  retryIncomingShare: retryIncomingShareMock,
  listenAndroidShares: vi.fn(async () => ({ remove: vi.fn() })),
  finishIncomingShare: finishIncomingShareMock,
}));

vi.mock('../../../../mobile/src/shell/opfs', () => ({
  opfsExists: vi.fn(async () => false),
  opfsRemove: vi.fn(async () => {}),
}));

import { IncomingShareSheet } from '../../../../mobile/src/shell/incoming-share';

describe('IncomingShareSheet mobile resilience & error boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stageIncomingFileMock.mockReset();
    dstuGetMock.mockReset();
    localStorage.clear();
  });

  it('renders multi-file attachments in a bounded scrollable list with complete wrapping filenames and unified daily study note copy', () => {
    const files = Array.from({ length: 8 }, (_, idx) => ({
      id: `f-${idx}`,
      name: `very_long_academic_paper_attachment_filename_section_${idx + 1}_2026_final_revised.pdf`,
      mime: 'application/pdf',
      uri: `content://share/${idx}`,
    }));

    render(
      <IncomingShareSheet
        share={{
          id: 'share-files-1',
          receivedAt: 1_700_000_000_000,
          text: '线性代数课堂重点分享',
          files,
        }}
        onRetry={vi.fn()}
        onDone={vi.fn()}
      />,
    );

    const listEl = screen.getByTestId('incoming-share-files-list');
    expect(listEl.className).toContain('max-h-36');
    expect(listEl.className).toContain('overflow-y-auto');
    expect(listEl.className).toContain('overscroll-contain');

    for (const file of files) {
      const item = screen.getByTitle(file.name);
      expect(listEl).toContainElement(item);
      expect(item.textContent).toBe(file.name);
      expect(item).toHaveClass('[overflow-wrap:anywhere]');
      expect(item).not.toHaveClass('truncate');
    }
    expect(
      screen.getByRole('button', { name: /追加到今日学习笔记/ }),
    ).toBeInTheDocument();
  });

  it('announces the current file and skips imported attachments when resuming', async () => {
    const key = 'dstu-incoming-share:share-resume';
    const progress = {
      nodes: { first: { id: 'saved', name: 'saved.pdf', type: 'file' } }, attached: [],
    };
    localStorage.setItem(key, JSON.stringify(progress));
    // Each attempt checks the saved file again in case it was deleted between attempts.
    dstuGetMock.mockResolvedValue({ ok: true, value: progress.nodes.first });
    const onDone = vi.fn();
    let fail!: (reason: Error) => void;
    stageIncomingFileMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const files = [
      { id: 'first', name: 'saved.pdf', mime: 'application/pdf', uri: 'content://share/first' },
      { id: 'second', name: 'next.pdf', mime: 'application/pdf', uri: 'content://share/second' },
    ];
    render(<IncomingShareSheet share={{ id: 'share-resume', receivedAt: 1700000000000, files }}
      onRetry={vi.fn()} onDone={onDone} />);
    const save = screen.getByRole('button', { name: '存入资料库' });
    fireEvent.click(save);
    expect(save).toBeDisabled();
    expect(dstuGetMock).toHaveBeenCalledWith('/saved');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('正在导入第 2 份，共 2 份 · next.pdf'));
    fail(new Error('空间不足'));
    expect(await screen.findByRole('alert')).toHaveTextContent('空间不足');
    expect(save).toBeEnabled();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(progress);
    stageIncomingFileMock.mockRejectedValueOnce(new Error('第二份仍无法读取'));
    fireEvent.click(save);
    await screen.findByText('第二份仍无法读取');
    expect(screen.getByRole('alert')).toHaveTextContent('第二份仍无法读取');
    expect(dstuGetMock.mock.calls.map(([path]) => path)).toEqual(['/saved', '/saved']);
    expect(stageIncomingFileMock.mock.calls.map(([file]) => file.id)).toEqual(['second', 'second']);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(progress);
    expect(finishIncomingShareMock).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('extracts structured non-Error rejection messages via getErrorMessage instead of [object Object]', async () => {
    stageIncomingFileMock.mockRejectedValueOnce({ message: '存储空间不足，无法暂存分享附件' });

    render(
      <IncomingShareSheet
        share={{
          id: 'share-err-obj',
          receivedAt: 1_700_000_000_000,
          files: [
            {
              id: 'f-1',
              name: 'lecture.pdf',
              mime: 'application/pdf',
              uri: 'content://share/1',
            },
          ],
        }}
        onRetry={vi.fn()}
        onDone={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '存入资料库' }));

    const alertEl = await screen.findByRole('alert');
    expect(alertEl).toHaveTextContent('存储空间不足，无法暂存分享附件');
    expect(alertEl.textContent).not.toContain('[object Object]');
  });

  it('catches unexpected render crashes in ErrorBoundary fallback and advances the share queue on dismiss', async () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onDone = vi.fn();

    try {
      // Malformed runtime share payload where files is truthy but files.map throws during render
      const malformedShare = {
        id: 'share-corrupt-1',
        receivedAt: 1_700_000_000_000,
        files: { length: 1 } as unknown as never[],
      };

      render(
        <IncomingShareSheet
          share={malformedShare}
          onRetry={vi.fn()}
          onDone={onDone}
        />,
      );

      const alertEl = await screen.findByRole('alert');
      expect(alertEl).toBeInTheDocument();

      const closeButtons = screen.getAllByRole('button', { name: '关闭' });
      fireEvent.click(closeButtons[closeButtons.length - 1]);
      await waitFor(() => {
        expect(finishIncomingShareMock).toHaveBeenCalledWith('share-corrupt-1');
      });
      expect(onDone).toHaveBeenCalledTimes(1);
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it('keeps the share until interrupted cleanup is retried, and only retries orphaned files still present', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onDone = vi.fn();
    try {
      localStorage.setItem(
        'dstu-incoming-share:share-cancel-orphans',
        JSON.stringify({
          nodes: {
            'f-1': { id: 'file_orphan_1', name: 'slide1.pdf', type: 'file', createdForShare: true },
            'f-2': { id: 'file_orphan_2', name: 'slide2.pdf', type: 'file', createdForShare: true },
            'f-attached': { id: 'file_consumed', name: 'already.pdf', type: 'file', createdForShare: true },
          },
          attached: ['file_consumed'],
        }),
      );
      dstuGetMock.mockImplementation(async (path: string) => ({
        ok: true, value: { id: path.slice(1), name: 'slide' + path.slice(-1) + '.pdf', type: 'file' },
      }));
      dstuDeleteMock
        .mockResolvedValueOnce({ ok: true, value: undefined })
        .mockRejectedValueOnce(new Error('network blip'));

      render(
        <IncomingShareSheet
          share={{
            id: 'share-cancel-orphans',
            receivedAt: 1_700_000_000_000,
            files: [
              { id: 'f-1', name: 'slide1.pdf', mime: 'application/pdf', uri: 'content://share/1' },
              { id: 'f-2', name: 'slide2.pdf', mime: 'application/pdf', uri: 'content://share/2' },
            ],
          }}
          onRetry={vi.fn()}
          onDone={onDone}
        />,
      );

      const closeButtons = screen.getAllByRole('button', { name: '关闭' });
      fireEvent.click(closeButtons[closeButtons.length - 1]);

      expect(await screen.findByRole('alert')).toHaveTextContent('slide2.pdf');
      expect(onDone).not.toHaveBeenCalled();
      expect(finishIncomingShareMock).not.toHaveBeenCalled();
      const key = 'dstu-incoming-share:share-cancel-orphans';
      const pending = JSON.parse(localStorage.getItem(key)!);
      expect(Object.keys(pending.nodes).sort()).toEqual(['f-2', 'f-attached']);
      expect(screen.getByRole('button', { name: '保留并关闭' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: '重试清理' }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(dstuDeleteMock.mock.calls.map(([path]) => path)).toEqual([
        '/file_orphan_1', '/file_orphan_2', '/file_orphan_2',
      ]);
      expect(finishIncomingShareMock).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem(key)).toBeNull();
      expect(dstuDeleteMock).toHaveBeenCalledWith('/file_orphan_1');
      expect(dstuDeleteMock).toHaveBeenCalledWith('/file_orphan_2');
      expect(dstuDeleteMock).not.toHaveBeenCalledWith('/file_consumed');
      expect(finishIncomingShareMock).toHaveBeenCalledWith('share-cancel-orphans');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
