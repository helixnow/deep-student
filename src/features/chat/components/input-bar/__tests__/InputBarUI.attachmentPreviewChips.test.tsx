import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { InputBarUI } from '../InputBarUI';
import { registerPdfPageRefSession } from '../pdfPageRefRouting';
import { dispatchTypedEvent } from '@/events';
import { AttachmentPanelBody } from '../AttachmentPanelBody';
import { useAttachmentUploadScope } from '../useAttachmentUploadScope';
import { sessionManager } from '../../../core/session/sessionManager';
import { createDefaultPanelStates } from '../../../core/types/common';
import type { AttachmentMeta } from '../../../core/types/common';

const { showGlobalNotificationMock } = vi.hoisted(() => ({
  showGlobalNotificationMock: vi.fn(),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

vi.mock('@/hooks/usePdfProcessingProgress', () => ({
  usePdfProcessingProgress: vi.fn(),
}));

vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({
    isDragging: false,
    dropZoneProps: {},
  }),
}));

vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({
    isMobile: false,
    isFullscreenContent: false,
  }),
}));

function renderInputBar({
  attachments,
  onSend = vi.fn(),
  inputValue = '',
  canSend = false,
  canAbort = false,
  isStreaming = false,
  onRemoveAttachment = vi.fn(),
  onOpenResourceLibrary = vi.fn(),
}: {
  attachments: AttachmentMeta[];
  onSend?: () => void;
  inputValue?: string;
  canSend?: boolean;
  canAbort?: boolean;
  isStreaming?: boolean;
  onRemoveAttachment?: ReturnType<typeof vi.fn>;
  onOpenResourceLibrary?: () => void;
}) {
  render(
    <InputBarUI
      inputValue={inputValue}
      canSend={canSend}
      canAbort={canAbort}
      isStreaming={isStreaming}
      attachments={attachments}
      panelStates={createDefaultPanelStates()}
      onInputChange={vi.fn()}
      onSend={onSend}
      onAbort={vi.fn()}
      onAddAttachment={vi.fn()}
      onUpdateAttachment={vi.fn()}
      onRemoveAttachment={onRemoveAttachment}
      onOpenResourceLibrary={onOpenResourceLibrary}
      onClearAttachments={vi.fn()}
      onSetPanelState={vi.fn()}
      placeholder="输入消息"
    />
  );
}

describe('InputBarUI attachment preview chips', () => {
  it('shares one scrolling strip between selected text and screenshots, keeping the scope trigger outside it', () => {
    const attachments: AttachmentMeta[] = [{
      id: 'shot', name: 'p2.png', type: 'image', mimeType: 'image/png', size: 2048, status: 'ready',
      injectModes: { image: ['image'] },
    }];
    const materials = [{ typeId: 'selection', resourceId: 'quote', hash: 'h', displayName: 'Book p. 2' }];
    render(<InputBarUI
      inputValue="" canSend canAbort={false} isStreaming={false} attachments={attachments}
      panelStates={createDefaultPanelStates()} onInputChange={vi.fn()} onSend={vi.fn()} onAbort={vi.fn()}
      onAddAttachment={vi.fn()} onUpdateAttachment={vi.fn()} onRemoveAttachment={vi.fn()} onClearAttachments={vi.fn()}
      onSetPanelState={vi.fn()} placeholder="Ask" pendingContextRefs={materials}
      onRemoveContextRef={vi.fn()} onClearContextRefs={vi.fn()}
      studyScope={{ materials, attachments, recipients: ['model'], route: 'model', authorityMode: 'ask',
        permissionPreset: 'cautious', webSearchEnabled: false, ragEnabled: false }}
    />);
    const strip = screen.getByTestId('composer-material-scroll');
    expect(strip).toHaveClass('flex-nowrap', 'overflow-x-auto');
    expect(within(strip).getByText('p. 2')).toBeInTheDocument();
    expect(within(strip).getByRole('listitem', { name: 'p2.png' })).toBeInTheDocument();
    expect(within(strip).getByTestId('attachment-chip-mode-shot')).toBeInTheDocument();
    const scope = screen.getByTestId('composer-study-scope');
    expect(screen.getByTestId('composer-material-row')).toContainElement(scope);
    expect(strip).not.toContainElement(scope);
  });

  it('ignores Enter with an empty composer and keeps Send disabled', () => {
    const onSend = vi.fn();
    renderInputBar({ attachments: [], onSend });

    fireEvent.keyDown(screen.getByTestId('input-bar-v2-textarea'), {
      key: 'Enter',
      code: 'Enter',
    });

    expect(screen.getByTestId('btn-send')).toBeDisabled();
    expect(onSend).not.toHaveBeenCalled();
    expect(showGlobalNotificationMock).not.toHaveBeenCalled();
  });

  it('opens a compact attachment launcher and uses its own resource picker callback', async () => {
    const onOpenResourceLibrary = vi.fn();
    renderInputBar({ attachments: [], onOpenResourceLibrary });

    fireEvent.click(screen.getByTestId('btn-toggle-attachments'));

    // 桌面端加号菜单：文件动作收在「添加文件」二级飞出层内（P1-1 改造后结构）
    fireEvent.click(await screen.findByTestId('plus-menu-add-file'));
    expect(await screen.findByTestId('plus-menu-add-attachment')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plus-menu-resource-library'));
    expect(onOpenResourceLibrary).toHaveBeenCalledTimes(1);
  });

  it('opens an attachment panel only for its addressed composer when two are mounted', () => {
    const mainPanel = vi.fn();
    const independentPanel = vi.fn();
    const unregisterMain = registerPdfPageRefSession('main');
    const unregisterIndependent = registerPdfPageRefSession('independent');
    const renderComposer = (sessionId: string, onSetPanelState: typeof mainPanel) => (
      <InputBarUI
        sessionId={sessionId}
        inputValue=""
        canSend={false}
        canAbort={false}
        isStreaming={false}
        attachments={[]}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        onAddAttachment={vi.fn()}
        onUpdateAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={onSetPanelState}
      />
    );

    try {
      render(<>{renderComposer('main', mainPanel)}{renderComposer('independent', independentPanel)}</>);
      dispatchTypedEvent('CHAT_V2_OPEN_ATTACHMENT_PANEL');
      expect(mainPanel).not.toHaveBeenCalled();
      expect(independentPanel).not.toHaveBeenCalled();

      dispatchTypedEvent('CHAT_V2_OPEN_ATTACHMENT_PANEL', { sessionId: 'independent' });
      expect(mainPanel).not.toHaveBeenCalled();
      expect(independentPanel).toHaveBeenCalledExactlyOnceWith('attachment', true);
    } finally {
      unregisterMain();
      unregisterIndependent();
    }
  });

  it('renders pending attachments as compact preview chips above the textarea', () => {
    const attachments: AttachmentMeta[] = [
      {
        id: 'att_psd',
        name: '1AI_图像 (1).psd',
        type: 'image',
        mimeType: 'image/vnd.adobe.photoshop',
        size: 1024,
        status: 'ready',
      },
      {
        id: 'att_txt',
        name: '安装教程.txt',
        type: 'document',
        mimeType: 'text/plain',
        size: 512,
        status: 'ready',
      },
    ];

    renderInputBar({ attachments });

    const previewList = screen.getByRole('list', { name: 'analysis:input_bar.attachments.title' });
    expect(within(previewList).getByRole('listitem', { name: '1AI_图像 (1).psd' })).toBeInTheDocument();
    expect(within(previewList).getByRole('listitem', { name: '安装教程.txt' })).toBeInTheDocument();
    expect(previewList).toHaveClass('attachment-preview-chips');
  });

  it('removes an attachment from its chip action', () => {
    const onRemoveAttachment = vi.fn();
    const attachments: AttachmentMeta[] = [
      {
        id: 'att_html',
        name: '族谱纵向图谱.html',
        type: 'document',
        mimeType: 'text/html',
        size: 4096,
        status: 'ready',
      },
    ];

    renderInputBar({ attachments, onRemoveAttachment });

    fireEvent.click(screen.getByRole('button', { name: /(?:移除|remove).*族谱纵向图谱\.html/i }));

    expect(onRemoveAttachment).toHaveBeenCalledWith('att_html');
  });

  it('keeps the remove action inside the chip and reveals it on hover or focus', () => {
    const attachments: AttachmentMeta[] = [
      {
        id: 'att_psd',
        name: '1AI_图像 (1).psd',
        type: 'image',
        mimeType: 'image/vnd.adobe.photoshop',
        size: 1024,
        status: 'ready',
      },
    ];

    renderInputBar({ attachments });

    expect(screen.getByTestId('attachment-chip-icon-att_psd')).toHaveClass('h-4', 'w-4');
    // chip title 现为「文件名 · 状态」，改用 listitem 定位 chip 按钮
    const chipItem = screen.getByRole('listitem', { name: '1AI_图像 (1).psd' });
    const chipButton = chipItem.querySelector('.attachment-preview-chip');
    expect(chipButton).not.toHaveClass('pr-8');
    expect(chipButton).toHaveClass('pr-2.5');
    expect(screen.getByRole('button', { name: /(?:移除|remove).*1AI_图像 \(1\)\.psd/i })).toHaveClass(
      'absolute',
      'inset-0',
      'opacity-0',
      'group-hover/attachment-chip:opacity-100',
      'focus-visible:opacity-100'
    );
  });

  it('keeps the remove action always visible with a 44x44px real button box on coarse pointers and narrow mobile', () => {
    const attachments: AttachmentMeta[] = [
      {
        id: 'att_touch',
        name: 'touch.png',
        type: 'image',
        mimeType: 'image/png',
        size: 1024,
        status: 'ready',
      },
    ];

    renderInputBar({ attachments });

    // 触屏 / 窄屏（<= 640px）没有 hover，删除按钮常显且实体 <button> 命中框扩大至 44×44px，
    // 图标容器同步扩至 44×44px 避免覆盖或挤压文件名文本
    expect(screen.getByTestId('attachment-chip-icon-att_touch')).toHaveClass(
      '[@media(pointer:coarse)]:min-h-11',
      '[@media(pointer:coarse)]:min-w-11',
      'max-sm:min-h-11',
      'max-sm:min-w-11'
    );
    expect(screen.getByRole('button', { name: /(?:移除|remove).*touch\.png/i })).toHaveClass(
      '[@media(pointer:coarse)]:opacity-100',
      '[@media(pointer:coarse)]:min-h-11',
      '[@media(pointer:coarse)]:min-w-11',
      'max-sm:opacity-100',
      'max-sm:min-h-11',
      'max-sm:min-w-11'
    );
    expect(screen.getByRole('list', { name: 'analysis:input_bar.attachments.title' })).toHaveClass(
      'max-sm:max-h-[52px]'
    );
  });

  it('does not show a ready confirmation badge on attachment preview icons', () => {
    const attachments: AttachmentMeta[] = [
      {
        id: 'att_ready',
        name: '讲义.pdf',
        type: 'document',
        mimeType: 'application/pdf',
        size: 2048,
        status: 'ready',
      },
    ];

    renderInputBar({ attachments });

    const iconHost = screen.getByTestId('attachment-chip-icon-att_ready');
    expect(iconHost.querySelector('.text-emerald-500')).not.toBeInTheDocument();
  });

  it('truncates long attachment filenames while keeping the full name in the chip title', () => {
    // ★ M6 修复后：文件名标签统一 max-w + truncate（超长文件名不再把 chip 撑爆），
    // 完整文件名保留在 chip 的 title 中
    const attachments: AttachmentMeta[] = [
      {
        id: 'att_icon',
        name: 'app-icon.png',
        type: 'image',
        mimeType: 'image/png',
        size: 1024,
        status: 'ready',
      },
    ];

    renderInputBar({ attachments });

    const filename = screen.getByText('app-icon.png');
    expect(filename).toHaveClass('max-w-[10rem]', 'truncate');
    const chipItem = screen.getByRole('listitem', { name: 'app-icon.png' });
    const chipButton = chipItem.querySelector('.attachment-preview-chip');
    expect(chipButton?.getAttribute('title')).toContain('app-icon.png');
  });

  it('keeps the enabled send and streaming stop controls high-contrast with semantic tokens', () => {
    const { rerender } = render(
      <InputBarUI
        inputValue="开始学习"
        canSend
        canAbort={false}
        isStreaming={false}
        attachments={[]}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        onAddAttachment={vi.fn()}
        onUpdateAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={vi.fn()}
        placeholder="输入消息"
      />
    );

    expect(screen.getByTestId('btn-send')).toHaveClass(
      '!border-foreground',
      '!bg-foreground',
      'hover:!bg-foreground/90',
      'active:!bg-foreground/85',
      '!text-background'
    );

    rerender(
      <InputBarUI
        inputValue=""
        canSend={false}
        canAbort
        isStreaming
        attachments={[]}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        onAddAttachment={vi.fn()}
        onUpdateAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={vi.fn()}
        placeholder="输入消息"
      />
    );

    expect(screen.getByTestId('btn-stop')).toHaveClass(
      '!border-foreground',
      '!bg-foreground',
      'hover:!bg-foreground/90',
      'active:!bg-foreground/85',
      '!text-background'
    );
  });

  it('keeps the stop control visible while streaming even when queue mode is enabled', () => {
    render(
      <InputBarUI
        inputValue="继续讲"
        canSend={false}
        canAbort
        canSubmit
        isStreaming
        queueEnabled
        attachments={[]}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        onAddAttachment={vi.fn()}
        onUpdateAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={vi.fn()}
        placeholder="输入消息"
      />
    );

    expect(screen.getByTestId('btn-stop')).toBeInTheDocument();
    expect(screen.queryByTestId('btn-send')).not.toBeInTheDocument();
  });

  it('sends on Enter while streaming when queue mode is enabled', () => {
    const onSend = vi.fn();
    const onAbort = vi.fn();

    render(
      <InputBarUI
        inputValue="继续讲"
        canSend={false}
        canAbort
        canSubmit
        isStreaming
        queueEnabled
        attachments={[]}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={onSend}
        onAbort={onAbort}
        onAddAttachment={vi.fn()}
        onUpdateAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={vi.fn()}
        placeholder="输入消息"
      />
    );

    fireEvent.keyDown(screen.getByTestId('input-bar-v2-textarea'), {
      key: 'Enter',
      code: 'Enter',
    });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onAbort).not.toHaveBeenCalled();
  });

  it('still stops when the Stop button is clicked during queue mode streaming', () => {
    const onAbort = vi.fn();

    render(
      <InputBarUI
        inputValue="继续讲"
        canSend={false}
        canAbort
        canSubmit
        isStreaming
        queueEnabled
        attachments={[]}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onAbort={onAbort}
        onAddAttachment={vi.fn()}
        onUpdateAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={vi.fn()}
        placeholder="输入消息"
      />
    );

    fireEvent.click(screen.getByTestId('btn-stop'));

    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('keeps Enter as Stop while streaming when queue mode is disabled', () => {
    const onAbort = vi.fn();

    render(
      <InputBarUI
        inputValue="继续讲"
        canSend={false}
        canAbort
        isStreaming
        attachments={[]}
        panelStates={createDefaultPanelStates()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onAbort={onAbort}
        onAddAttachment={vi.fn()}
        onUpdateAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onClearAttachments={vi.fn()}
        onSetPanelState={vi.fn()}
        placeholder="输入消息"
      />
    );

    fireEvent.keyDown(screen.getByTestId('input-bar-v2-textarea'), {
      key: 'Enter',
      code: 'Enter',
    });

    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('exposes a clickable inject-mode switcher directly on PDF attachment chips', async () => {
    const onUpdateAttachment = vi.fn();
    const pdfAttachment: AttachmentMeta = {
      id: 'att_pdf_scanned',
      name: 'scanned-2p.pdf',
      type: 'document',
      mimeType: 'application/pdf',
      size: 4096,
      status: 'ready',
      injectModes: { pdf: ['image'] },
      processingStatus: {
        stage: 'completed',
        readyModes: ['image', 'ocr', 'text'],
        totalPages: 2,
      },
    };

    render(
      <InputBarUI
        inputValue=""
        canSend
        canAbort={false}
        isStreaming={false}
        attachments={[pdfAttachment]}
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
    );

    const modeTrigger = screen.getByTestId('attachment-chip-mode-att_pdf_scanned');
    fireEvent.click(modeTrigger);

    // Clicking the mode pill opens AttachmentInjectModeSelector with OCR toggle
    const ocrBtn = await screen.findByRole('button', { name: /OCR/i });
    fireEvent.click(ocrBtn);

    expect(onUpdateAttachment).toHaveBeenCalledWith('att_pdf_scanned', {
      injectModes: { pdf: ['image', 'ocr'] },
    });
  });

  it('shows an inline not-ready status hint inside the mode popover when selected OCR is unavailable', async () => {
    const partialPdf: AttachmentMeta = {
      id: 'att_pdf_partial',
      name: 'scanned-only.pdf',
      type: 'document',
      mimeType: 'application/pdf',
      size: 4096,
      status: 'ready',
      injectModes: { pdf: ['image', 'ocr'] },
      processingStatus: {
        stage: 'completed',
        readyModes: ['image'],
        totalPages: 2,
      },
    };

    const onUpdateAttachment = vi.fn();
    render(
      <InputBarUI
        inputValue=""
        canSend
        canAbort={false}
        isStreaming={false}
        attachments={[partialPdf]}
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
    );
    const modeTrigger = screen.getByTestId('attachment-chip-mode-att_pdf_partial');
    fireEvent.click(modeTrigger);

    const statusHint = await screen.findByTestId('attachment-chip-mode-status-att_pdf_partial');
    expect(statusHint).toBeInTheDocument();
    expect(statusHint.textContent).toMatch(/OCR|ocr/i);

    const useReadyBtn = screen.getByTestId('attachment-chip-use-ready-att_pdf_partial');
    fireEvent.click(useReadyBtn);
    expect(onUpdateAttachment).toHaveBeenCalledWith('att_pdf_partial', {
      injectModes: { pdf: ['image'] },
    });
  });

  it('preserves active session blob: image preview URL across InputBarUI responsive/shell remounts', async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createMock = vi.fn(() => 'blob:mock-remount-thumb');
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;

    const sessionId = 'sess_blob_remount_guard';
    const store = sessionManager.getOrCreate(sessionId);

    function ScopeAndBarHarness({ attachments }: { attachments: AttachmentMeta[] }) {
      const { beginUpload } = useAttachmentUploadScope(sessionId, attachments);
      React.useEffect(() => {
        if (attachments.length === 1 && !attachments[0].previewUrl) {
          const file = new File(['png-bytes'], 'chart.png', { type: 'image/png' });
          const task = beginUpload(attachments[0].id, file);
          store.getState().updateAttachment(attachments[0].id, {
            status: 'ready',
            previewUrl: task.previewUrl,
          });
          task.finish();
        }
      }, [attachments, beginUpload]);

      return (
        <InputBarUI
          sessionId={sessionId}
          inputValue=""
          canSend
          canAbort={false}
          isStreaming={false}
          attachments={attachments}
          panelStates={createDefaultPanelStates()}
          onInputChange={vi.fn()}
          onSend={vi.fn()}
          onAbort={vi.fn()}
          onAddAttachment={(att) => store.getState().addAttachment(att)}
          onUpdateAttachment={(id, patch) => store.getState().updateAttachment(id, patch)}
          onRemoveAttachment={(id) => store.getState().removeAttachment(id)}
          onClearAttachments={() => store.getState().clearAttachments()}
          onSetPanelState={vi.fn()}
          placeholder="输入消息"
        />
      );
    }

    try {
      store.getState().addAttachment({
        id: 'att_live_blob',
        name: 'chart.png',
        type: 'image',
        mimeType: 'image/png',
        size: 128,
        status: 'uploading',
      });

      const firstMount = render(<ScopeAndBarHarness attachments={store.getState().attachments} />);
      firstMount.rerender(<ScopeAndBarHarness attachments={store.getState().attachments} />);

      expect(store.getState().attachments[0]?.previewUrl).toBe('blob:mock-remount-thumb');
      expect(revokeMock).not.toHaveBeenCalled();

      // Unmount old shell InputBarUI (e.g. 768 <-> 767 or Classic <-> Workbench)
      firstMount.unmount();
      expect(revokeMock).not.toHaveBeenCalled();

      // Remount in new shell: thumbnail src remains live
      const secondMount = render(<ScopeAndBarHarness attachments={store.getState().attachments} />);
      const thumbImg = secondMount.container.querySelector('img[src="blob:mock-remount-thumb"]');
      expect(thumbImg).not.toBeNull();

      // Removing attachment from the store revokes the blob URL exactly once
      store.getState().removeAttachment('att_live_blob');
      expect(revokeMock).toHaveBeenCalledTimes(1);
      expect(revokeMock).toHaveBeenCalledWith('blob:mock-remount-thumb');
      secondMount.unmount();
    } finally {
      await sessionManager.destroy(sessionId);
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  it('wraps AttachmentPanelBody desktop header actions cleanly for narrow 290px popovers', () => {
    const sampleAttachment: AttachmentMeta = {
      id: 'att_wrap_1',
      name: 'lecture.pdf',
      type: 'document',
      mimeType: 'application/pdf',
      size: 2048,
      status: 'ready',
    };

    const { container } = render(
      <div style={{ width: '290px' }}>
        <AttachmentPanelBody
          attachments={[sampleAttachment]}
          isMobileEnv={false}
          pdfStatusMap={new Map()}
          formatModeList={(modes) => modes.join(', ')}
          onPickFiles={vi.fn()}
          onOpenResourceLibrary={vi.fn()}
          onOpenCamera={vi.fn()}
          onClearAttachments={vi.fn()}
          onClose={vi.fn()}
          onRemoveAttachment={vi.fn()}
          onRetryProcessing={vi.fn()}
        />
      </div>,
    );

    const closeBtn = screen.getByRole('button', { name: /关闭|close/i });
    expect(closeBtn).toHaveClass('shrink-0');
    const actionGroup = closeBtn.parentElement;
    expect(actionGroup).not.toBeNull();
    expect(actionGroup).toHaveClass('flex-wrap', 'gap-1.5', 'min-w-0');
    expect(actionGroup?.parentElement).toHaveClass('flex-wrap', 'gap-1.5', 'min-w-0');
    expect(container.querySelectorAll('button.shrink-0').length).toBeGreaterThanOrEqual(4);
  });
});
