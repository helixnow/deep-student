/**
 * #449 回归：资源库引用进来、却没有任何处理状态的 PDF 附件
 * （status=ready + 空 readyModes，例如修复前加入的草稿附件）必须被兜底轮询覆盖：
 * 按 sourceId（VFS 文件 ID）补查后端状态，完成后解除发送拦截。
 */
import React, { useCallback, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { retryPdfProcessing } from '@/api/vfsPdfProcessingApi';
import { AttachmentPanelBody } from '../AttachmentPanelBody';
import { fetchLibraryAttachmentProcessing } from '../libraryAttachmentProcessing';
import { InputBarUI } from '../InputBarUI';
import { createDefaultPanelStates } from '../../../core/types/common';
import type { AttachmentMeta } from '../../../core/types/common';
import { usePdfProcessingStore } from '@/features/pdf/stores/pdfProcessingStore';

const { getBatchPdfProcessingStatusMock } = vi.hoisted(() => ({
  getBatchPdfProcessingStatusMock: vi.fn(),
}));

// The shared test translator only includes core chat namespaces.
vi.mock('react-i18next', async importOriginal => {
  const original = await importOriginal<typeof import('react-i18next')>();
  const { createInstance } = await import('i18next');
  const pdf = (await import('@/locales/zh-CN/pdf.json')).default;
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { pdf } } });
  const base = original.useTranslation();
  const t = (key: string, options = {}) => key.startsWith('pdf:') ? i18n.t(key, options) : base.t(key, options);
  return { ...original, useTranslation: () => ({ ...base, t }) };
});

vi.mock('@/api/vfsPdfProcessingApi', () => ({
  getBatchPdfProcessingStatus: getBatchPdfProcessingStatusMock,
  retryPdfProcessing: vi.fn(),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/hooks/usePdfProcessingProgress', () => ({
  usePdfProcessingProgress: vi.fn(),
}));

vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false, dropZoneProps: {} }),
}));

vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({ isMobile: false, isFullscreenContent: false }),
}));

const SOURCE_ID = 'file_5mMaqe5yDr';

function StatefulInputBar({ initial }: { initial: AttachmentMeta[] }) {
  const [attachments, setAttachments] = useState(initial);
  const onUpdateAttachment = useCallback((id: string, updates: Partial<AttachmentMeta>) => {
    setAttachments(prev => prev.map(a => (a.id === id ? { ...a, ...updates } : a)));
  }, []);
  return (
    <>
      <div data-testid="att-status">{attachments[0]?.status}</div>
      <InputBarUI
        inputValue="讲讲这一章"
        canSend
        canAbort={false}
        isStreaming={false}
        attachments={attachments}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        onAddAttachment={vi.fn()}
        onUpdateAttachment={onUpdateAttachment}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={vi.fn()}
        placeholder="输入消息"
      />
    </>
  );
}

function libraryPdfWithoutStatus(): AttachmentMeta {
  return {
    id: `vfs-${SOURCE_ID}-1`,
    name: 'ch02（第二讲 运算放大器）.pdf',
    type: 'document',
    mimeType: 'application/pdf',
    size: 0,
    status: 'ready',
    resourceId: 'res_EVzR7CkaL4',
    sourceId: SOURCE_ID,
    injectModes: { pdf: ['text'] },
  };
}

beforeEach(() => {
  getBatchPdfProcessingStatusMock.mockReset();
  vi.mocked(retryPdfProcessing).mockReset();
  usePdfProcessingStore.getState().clear();
});

describe('InputBarUI poll covers library PDFs without processing status (#449)', () => {
  it.each(['ready', 'error'] as const)('restarts %s media without letting a previous terminal status win', async status => {
    const previous = {
      stage: status === 'ready' ? 'completed_with_issues' as const : 'error' as const,
      readyModes: ['image' as const], percent: 100,
    };
    const pending = Promise.withResolvers<void>();
    vi.mocked(retryPdfProcessing).mockReturnValueOnce(pending.promise);
    usePdfProcessingStore.getState().setFullStatus(SOURCE_ID, previous);
    getBatchPdfProcessingStatusMock.mockResolvedValue({ statuses: { [SOURCE_ID]: previous } });
    render(<StatefulInputBar initial={[{
      ...libraryPdfWithoutStatus(), status, name: 'photo.jpg', type: 'image', mimeType: 'image/jpeg',
      injectModes: { image: ['image', 'ocr'] }, processingStatus: previous,
    }]} />);
    const retry = screen.getByRole('button', { name: '重试 photo.jpg' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retryPdfProcessing).toHaveBeenCalledExactlyOnceWith(SOURCE_ID);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('att-status')).toHaveTextContent('processing');
    await act(async () => { pending.resolve(); });
    act(() => usePdfProcessingStore.getState().update(SOURCE_ID, {
      stage: 'completed', percent: 100, readyModes: ['image', 'ocr'],
    }));
    await waitFor(() => expect(screen.getByTestId('att-status')).toHaveTextContent('ready'));
    expect(screen.queryByRole('button', { name: '重试 photo.jpg' })).toBeNull();
  });

  it('keeps the usable image when starting OCR again fails', async () => {
    vi.mocked(retryPdfProcessing).mockRejectedValueOnce(new Error('offline'));
    render(<StatefulInputBar initial={[{
      ...libraryPdfWithoutStatus(), name: 'photo.jpg', type: 'image', mimeType: 'image/jpeg',
      injectModes: { image: ['image', 'ocr'] },
      processingStatus: { stage: 'completed_with_issues', percent: 100, readyModes: ['image'] },
    }]} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试 photo.jpg' })); });
    expect(retryPdfProcessing).toHaveBeenCalledExactlyOnceWith(SOURCE_ID);
    expect(screen.getByTestId('att-status')).toHaveTextContent('ready');
    expect(screen.getByRole('button', { name: '重试 photo.jpg' })).toBeEnabled();
  });

  it('polls by sourceId and unblocks send once the backend reports completed', async () => {
    getBatchPdfProcessingStatusMock.mockResolvedValue({
      statuses: {
        [SOURCE_ID]: { stage: 'completed', percent: 100, readyModes: ['text', 'image'], mediaType: 'pdf' },
      },
    });

    render(<StatefulInputBar initial={[libraryPdfWithoutStatus()]} />);

    await waitFor(() => {
      expect(getBatchPdfProcessingStatusMock).toHaveBeenCalledWith([SOURCE_ID]);
    });
    await waitFor(() => {
      expect(screen.getByTestId('att-status')).toHaveTextContent('ready');
    });
    await waitFor(() => {
      expect(screen.getByTestId('btn-send')).toBeEnabled();
    });
  });

  it('keeps send blocked while the backend still reports processing', async () => {
    getBatchPdfProcessingStatusMock.mockResolvedValue({
      statuses: {
        [SOURCE_ID]: { stage: 'page_rendering', percent: 10, readyModes: [], mediaType: 'pdf' },
      },
    });

    render(<StatefulInputBar initial={[libraryPdfWithoutStatus()]} />);

    await waitFor(() => {
      expect(getBatchPdfProcessingStatusMock).toHaveBeenCalledWith([SOURCE_ID]);
    });
    expect(screen.getByTestId('att-status')).toHaveTextContent('processing');
    expect(screen.getByTestId('btn-send')).toBeDisabled();
  });
});

describe('PDF processing results in the composer', () => {
  const issue = 'ocr_processing: 有 2 页 OCR 失败，可重试。已识别的页面会保留';
  const partial = {
    stage: 'completed_with_issues' as const, error: issue, percent: 100,
    readyModes: ['text' as const, 'ocr' as const, 'image' as const], totalPages: 8, mediaType: 'pdf' as const,
  };

  it('shows failed pages alongside usable OCR, persists the details and retries the same file once', async () => {
    const att = libraryPdfWithoutStatus();
    const pending = Promise.withResolvers<void>();
    vi.mocked(retryPdfProcessing).mockReturnValueOnce(pending.promise);
    getBatchPdfProcessingStatusMock.mockResolvedValue({ statuses: { [SOURCE_ID]: partial } });
    render(<StatefulInputBar initial={[{ ...att, injectModes: { pdf: ['ocr'] } }]} />);
    await act(async () => {});
    expect(usePdfProcessingStore.getState().get(SOURCE_ID)).toMatchObject(partial);
    expect(screen.getByTestId('att-status')).toHaveTextContent('ready');
    expect(screen.getByTestId('btn-send')).toBeEnabled();
    act(() => { usePdfProcessingStore.getState().clear(); });
    const retry = screen.getByRole('button', { name: '重试 ' + att.name });
    fireEvent.click(screen.getByTestId('attachment-chip-mode-' + att.id));
    const note = await screen.findByTestId('attachment-chip-mode-status-' + att.id);
    expect(note).toHaveTextContent('2 页识别失败');
    expect(note).not.toHaveTextContent('ocr_processing');
    expect(screen.queryByTestId('attachment-chip-use-ready-' + att.id)).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retryPdfProcessing).toHaveBeenCalledExactlyOnceWith(SOURCE_ID);
    expect(usePdfProcessingStore.getState().get(SOURCE_ID)).toMatchObject({ stage: 'pending', readyModes: partial.readyModes });
    await act(async () => { pending.resolve(); });
    act(() => { usePdfProcessingStore.getState().setCompleted(SOURCE_ID, partial.readyModes); });
    expect(screen.queryByRole('button', { name: '重试 ' + att.name })).toBeNull();
    expect(screen.getByTestId('att-status')).toHaveTextContent('ready');
  });

  it('allows choosing a ready mode without offering a no-op retry on a clean completion', () => {
    const att = libraryPdfWithoutStatus();
    render(<StatefulInputBar initial={[{ ...att, processingStatus: {
      stage: 'completed', percent: 100, readyModes: ['image'],
    } }]} />);
    expect(screen.queryByRole('button', { name: '重试 ' + att.name })).toBeNull();
    expect(screen.getByTestId('attachment-chip-mode-' + att.id)).toBeEnabled();
  });

  it('keeps the newer retry when a library lookup resolves out of order', async () => {
    const old = Promise.withResolvers<unknown>();
    getBatchPdfProcessingStatusMock.mockReturnValueOnce(old.promise);
    const read = fetchLibraryAttachmentProcessing(libraryPdfWithoutStatus());
    const next = { stage: 'ocr_processing' as const, percent: 25, readyModes: ['image' as const] };
    usePdfProcessingStore.getState().setFullStatus(SOURCE_ID, next);
    old.resolve({ statuses: { [SOURCE_ID]: partial } });
    expect(await read).toMatchObject({ status: 'processing', processingStatus: next });
    expect(usePdfProcessingStore.getState().get(SOURCE_ID)).toBe(next);
  });

  it('settles a terminal PDF without modes as an error and recovers from the viewer', async () => {
    const att = libraryPdfWithoutStatus();
    getBatchPdfProcessingStatusMock.mockResolvedValue({ statuses: { [SOURCE_ID]: { ...partial, readyModes: [] } } });
    render(<StatefulInputBar initial={[att]} />);
    await act(async () => {});
    expect(screen.getByTestId('att-status')).toHaveTextContent('error');
    expect(getBatchPdfProcessingStatusMock).toHaveBeenCalledTimes(1);
    act(() => { usePdfProcessingStore.getState().setFullStatus(SOURCE_ID, {
      stage: 'completed', percent: 100, readyModes: ['text', 'image'],
    }); });
    expect(screen.getByTestId('att-status')).toHaveTextContent('ready');
    expect(screen.queryByRole('button', { name: '重试 ' + att.name })).toBeNull();
  });

  it('keeps a cancelled PDF but blocks sending a missing selected mode until the reader resumes', async () => {
    const cancelled = { stage: 'cancelled', currentPage: 1, totalPages: 3, percent: 33, readyModes: ['image'] };
    getBatchPdfProcessingStatusMock.mockResolvedValue({ statuses: { [SOURCE_ID]: cancelled } });
    render(<StatefulInputBar initial={[libraryPdfWithoutStatus()]} />);
    await act(async () => {});
    expect(screen.getByTestId('att-status')).toHaveTextContent('ready');
    expect(screen.getByTestId('btn-send')).toBeDisabled();
    act(() => usePdfProcessingStore.getState().setFullStatus(SOURCE_ID, {
      stage: 'completed', percent: 100, readyModes: ['text', 'image'],
    }));
    expect(screen.getByTestId('btn-send')).toBeEnabled();
    expect(getBatchPdfProcessingStatusMock).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('resumes a cancelled PDF exactly once with ready text present = %s', async textReady => {
    const att = libraryPdfWithoutStatus();
    const cancelled = {
      stage: 'cancelled', currentPage: 1, totalPages: 3, percent: 33, readyModes: textReady ? ['text'] : [],
    };
    const continuation = Promise.withResolvers<void>();
    vi.mocked(retryPdfProcessing).mockReturnValueOnce(continuation.promise);
    getBatchPdfProcessingStatusMock.mockResolvedValue({ statuses: { [SOURCE_ID]: cancelled } });
    render(<StatefulInputBar initial={[att]} />);
    const resume = await screen.findByRole('button', { name: '继续处理 PDF · ' + att.name });
    expect(screen.getByTestId('att-status')).toHaveTextContent(textReady ? 'ready' : 'error');
    if (textReady) expect(screen.getByTestId('btn-send')).toBeEnabled();
    fireEvent.click(resume);
    fireEvent.click(resume);
    expect(retryPdfProcessing).toHaveBeenCalledExactlyOnceWith(SOURCE_ID);
    expect(usePdfProcessingStore.getState().get(SOURCE_ID)).toMatchObject({
      stage: 'pending', readyModes: cancelled.readyModes,
    });
    await act(async () => { continuation.resolve(); });
    act(() => usePdfProcessingStore.getState().setCompleted(SOURCE_ID, ['text', 'ocr']));
    expect(screen.getByTestId('att-status')).toHaveTextContent('ready');
    expect(screen.queryByRole('button', { name: '继续处理 PDF · ' + att.name })).toBeNull();
  });

  it.each([true, false])('names the retry target and exposes the issue in the attachment panel (mobile %s)', async isMobile => {
    const retry = vi.fn();
    const att = { ...libraryPdfWithoutStatus(), processingStatus: partial };
    render(<AttachmentPanelBody attachments={[att]} isMobile={isMobile} isMobileEnv={isMobile}
      pdfStatusMap={new Map()} formatModeList={modes => modes.join(', ')}
      onPickFiles={vi.fn()} onOpenResourceLibrary={vi.fn()} onOpenCamera={vi.fn()} onClose={vi.fn()}
      onRetryAttachment={retry} onInjectModesChange={vi.fn()} onRemoveAttachment={vi.fn()} onClearAttachments={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('2 页识别失败');
    const button = screen.getByRole('button', { name: '重试 ' + att.name });
    const user = userEvent.setup();
    if (isMobile) {
      await user.pointer([{ keys: '[TouchA]', target: button }]);
    } else {
      button.focus();
      await user.tab();
      await user.tab({ shift: true });
      expect(button).toHaveFocus();
      await user.keyboard('{Enter}');
    }
    expect(retry).toHaveBeenCalledExactlyOnceWith(att);
  });
});
