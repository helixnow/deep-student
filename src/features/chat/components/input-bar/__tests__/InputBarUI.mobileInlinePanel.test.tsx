import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { sessionManager } from '../../../core/session/sessionManager';
import {
  awaitChatPrefillRender, requestChatNewSession, takeNewSessionPrefill, resetChatNavigationHandshakeForTest,
} from '../../../navigation/pendingChatNavigation';
import { InputBarUI } from '../InputBarUI';
import { createDefaultPanelStates } from '../../../core/types/common';
import type { AttachmentMeta, PanelStates } from '../../../core/types/common';

vi.mock('@/hooks/usePdfProcessingProgress', () => ({
  usePdfProcessingProgress: vi.fn(),
}));

vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({
    isDragging: false,
    dropZoneProps: {},
  }),
}));

// 📱 移动端布局断点
vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({
    isMobile: true,
    isFullscreenContent: false,
  }),
}));

function renderInputBar(overrides: Partial<React.ComponentProps<typeof InputBarUI>> = {}) {
  const props: React.ComponentProps<typeof InputBarUI> = {
    inputValue: '',
    canSend: false,
    canAbort: false,
    isStreaming: false,
    attachments: [],
    panelStates: createDefaultPanelStates(),
    onInputChange: vi.fn(),
    onSend: vi.fn(),
    onAbort: vi.fn(),
    onAddAttachment: vi.fn(),
    onUpdateAttachment: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onClearAttachments: vi.fn(),
    onSetPanelState: vi.fn(),
    placeholder: '输入消息',
    ...overrides,
  };

  return render(<InputBarUI {...props} />);
}

function panelStatesWith(open: Partial<PanelStates>): PanelStates {
  return { ...createDefaultPanelStates(), ...open };
}

describe('InputBarUI mobile inline composer panels (P0-1)', () => {
  it('acknowledges the mounted target textarea once without sending', () => {
    const current = vi.spyOn(sessionManager, 'getCurrentSessionId').mockReturnValue('sess_target');
    const result = vi.fn();
    const onSend = vi.fn();
    try {
      requestChatNewSession({ content: 'A', onPrefillResult: result });
      awaitChatPrefillRender('sess_target', takeNewSessionPrefill()!);
      expect(result).not.toHaveBeenCalled();
      const view = renderInputBar({ inputValue: 'A', sessionId: 'sess_target', onSend });
      expect(view.container.querySelector('textarea')?.value).toBe('A');
      expect(result.mock.calls).toEqual([[true, 'sess_target']]);
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      current.mockRestore();
      resetChatNavigationHandshakeForTest();
    }
  });

  it('drafts a one-question quiz from the mobile menu without sending or clearing attachments', async () => {
    const onInputChange = vi.fn();
    const onSend = vi.fn();
    const onExecuteBuiltinSlashCommand = vi.fn();
    const onClearAttachments = vi.fn();
    const onRemoveAttachment = vi.fn();
    const draft = '卫星升轨\n比较两个圆轨道的速度';
    renderInputBar({
      inputValue: draft,
      canSend: true,
      attachments: [{
        id: 'a1', name: 'orbit.pdf', type: 'document', mimeType: 'application/pdf',
        size: 2048, status: 'ready', sourceId: 'orbit',
      }],
      onInputChange, onSend, onExecuteBuiltinSlashCommand, onClearAttachments, onRemoveAttachment,
    });

    fireEvent.click(screen.getByTestId('btn-toggle-attachments'));
    expect(onInputChange).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText('自测 · 先让我答'));
    expect(onInputChange).toHaveBeenCalledWith(`/quiz --wait ${draft}`);
    expect(onSend).not.toHaveBeenCalled();
    expect(onExecuteBuiltinSlashCommand).not.toHaveBeenCalled();
    expect(onClearAttachments).not.toHaveBeenCalled();
    expect(onRemoveAttachment).not.toHaveBeenCalled();
    expect(screen.getByRole('listitem', { name: 'orbit.pdf' })).toBeInTheDocument();
  });

  it('renders the attachment panel inline inside the composer shell instead of a portal overlay', () => {
    renderInputBar({ panelStates: panelStatesWith({ attachment: true }) });

    const root = screen.getByTestId('input-bar-v2-root');
    const inlinePanel = root.querySelector('[data-composer-panel-inline="attachment"]');
    expect(inlinePanel).not.toBeNull();
    // 面板随文档流展开，不再走 createPortal + fixed 浮层
    expect(document.querySelector('[data-composer-panel-overlay]')).toBeNull();
  });

  it('renders plugin panels (model) through the inline slot on mobile', () => {
    renderInputBar({
      panelStates: panelStatesWith({ model: true }),
      renderModelPanel: () => <div data-testid="model-panel-body">models</div>,
    });

    const root = screen.getByTestId('input-bar-v2-root');
    const inlinePanel = root.querySelector('[data-composer-panel-inline="model"]');
    expect(inlinePanel).not.toBeNull();
    expect(screen.getByTestId('model-panel-body')).toBeInTheDocument();
    expect(document.querySelector('[data-composer-panel-overlay]')).toBeNull();
  });

  it('does not duplicate the model chip in the mobile tool row', () => {
    renderInputBar({
      renderModelPanel: () => <div data-testid="model-panel-body">models</div>,
      onToggleThinking: vi.fn(),
      runtimeModelLabel: 'GPT-6-mini',
    });

    expect(screen.queryByTestId('mobile-model-chip')).toBeNull();
  });

  it('folds the attachment panel header actions into a more menu on mobile (P1-4)', () => {
    renderInputBar({ panelStates: panelStatesWith({ attachment: true }) });

    expect(screen.getByTestId('attachment-panel-more')).toBeInTheDocument();
  });

  it('keeps PDF attachments in a compact collapsed pill strip on mobile instead of auto-expanding the inline panel', () => {
    const onSetPanelState = vi.fn();
    const onRemoveAttachment = vi.fn();
    const pdfAttachment: AttachmentMeta = {
      id: 'att_mobile_pdf',
      name: 'lecture-notes.pdf',
      type: 'document',
      mimeType: 'application/pdf',
      size: 20480,
      status: 'ready',
      sourceId: 'src_mobile_pdf',
      injectModes: { pdf: ['text'] },
      processingStatus: {
        stage: 'completed',
        readyModes: ['text'],
        totalPages: 4,
      },
    };

    renderInputBar({
      attachments: [pdfAttachment],
      onSetPanelState,
      onRemoveAttachment,
    });

    // 上传/资源注入事件在移动端不自动顶起半屏内联附件面板
    window.dispatchEvent(new CustomEvent('CHAT_V2_OPEN_ATTACHMENT_PANEL'));
    expect(onSetPanelState).not.toHaveBeenCalledWith('attachment', true);

    const root = screen.getByTestId('input-bar-v2-root');
    expect(root.querySelector('[data-composer-panel-inline="attachment"]')).toBeNull();

    // 附件条约束为单行紧凑高度，且制卡提示在窄屏隐藏避免叠加撑高输入区
    const previewList = screen.getByRole('list', { name: 'analysis:input_bar.attachments.title' });
    expect(previewList).toHaveClass('max-sm:max-h-[52px]');
    expect(screen.queryByTestId('flashcard-hint')).toBeNull();

    // 删除按钮实体命中框在移动端达到 44×44px，点击删除不误触展开详情
    const removeBtn = screen.getByRole('button', { name: /(?:移除|remove).*lecture-notes\.pdf/i });
    expect(removeBtn).toHaveClass('max-sm:min-h-11', 'max-sm:min-w-11');
    fireEvent.click(removeBtn);
    expect(onRemoveAttachment).toHaveBeenCalledWith('att_mobile_pdf');
    expect(onSetPanelState).not.toHaveBeenCalled();

    // 用户仍可手动点击胶囊按需展开附件详情面板
    const chipItem = screen.getByRole('listitem', { name: 'lecture-notes.pdf' });
    const chipBtn = chipItem.querySelector('.attachment-preview-chip');
    expect(chipBtn).not.toBeNull();
    fireEvent.click(chipBtn!);
    expect(onSetPanelState).toHaveBeenCalledWith('attachment', true);
  });
});
