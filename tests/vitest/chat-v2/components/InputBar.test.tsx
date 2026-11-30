/**
 * Chat V2 - InputBarUI 单元测试
 *
 * 测试要点：
 * - canSend 为 false 时应该禁用发送按钮
 * - canSend 为 true 且有内容时应该启用发送按钮
 * - 流式时应该显示停止按钮
 * - 提交时应该调用 onSend
 * - 流式时点击停止应该调用 onAbort
 * - 流式时输入框保持可用以允许提前输入下一条消息
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useState } from 'react';
import { InputBarUI } from '@/features/chat/components/input-bar';
import { createDefaultPanelStates } from '@/features/chat/core/types/common';

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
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

// Mock i18n
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => {
        const translations: Record<string, string> = {
          'inputBar.placeholder': 'Type a message...',
          'chatV2:inputBar.placeholder': 'Type a message...',
          'inputBar.send': 'Send',
          'chatV2:inputBar.send': 'Send',
          'inputBar.stop': 'Stop',
          'chatV2:inputBar.stop': 'Stop',
          'inputBar.addAttachment': 'Add attachment',
          'chatV2:inputBar.addAttachment': 'Add attachment',
          'inputBar.shortcut': 'Press Enter to send',
          'chatV2:inputBar.shortcut': 'Press Enter to send',
        };
        return translations[key] || key;
      },
      i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
    }),
  };
});

function renderInputBar(
  props: Partial<React.ComponentProps<typeof InputBarUI>> = {},
) {
  const onSend = props.onSend ?? vi.fn();
  const onAbort = props.onAbort ?? vi.fn();
  const onInputChange = props.onInputChange ?? vi.fn();

  const view = render(
    <InputBarUI
      inputValue=""
      canSend={true}
      canAbort={false}
      isStreaming={false}
      attachments={[]}
      panelStates={createDefaultPanelStates()}
      onInputChange={onInputChange}
      onSend={onSend}
      onAbort={onAbort}
      onAddAttachment={vi.fn()}
      onUpdateAttachment={vi.fn()}
      onRemoveAttachment={vi.fn()}
      onClearAttachments={vi.fn()}
      onSetPanelState={vi.fn()}
      placeholder="Type a message..."
      {...props}
    />,
  );

  return { ...view, onSend, onAbort, onInputChange };
}

function StatefulInputBar({
  onSend,
  onAbort,
}: {
  onSend: () => void;
  onAbort: () => void;
}) {
  const [value, setValue] = useState('');
  return (
    <InputBarUI
      inputValue={value}
      canSend={true}
      canAbort={false}
      isStreaming={false}
      attachments={[]}
      panelStates={createDefaultPanelStates()}
      onInputChange={setValue}
      onSend={onSend}
      onAbort={onAbort}
      onAddAttachment={vi.fn()}
      onUpdateAttachment={vi.fn()}
      onRemoveAttachment={vi.fn()}
      onClearAttachments={vi.fn()}
      onSetPanelState={vi.fn()}
      placeholder="Type a message..."
    />
  );
}

describe('InputBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should disable send button when canSend is false', () => {
    renderInputBar({ canSend: false, isStreaming: false, inputValue: 'hello' });

    const sendButton = screen.getByTestId('btn-send');
    expect(sendButton).toBeDisabled();
  });

  it('should enable send button when canSend is true', () => {
    renderInputBar({ canSend: true, isStreaming: false, inputValue: 'hello' });

    const sendButton = screen.getByTestId('btn-send');
    expect(sendButton).not.toBeDisabled();
  });

  it('should show stop button when streaming', () => {
    renderInputBar({ isStreaming: true, canSend: false, canAbort: true });

    const stopButton = screen.getByTestId('btn-stop');
    expect(stopButton).toBeInTheDocument();
  });

  it('should call sendMessage on submit', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();

    render(<StatefulInputBar onSend={onSend} onAbort={vi.fn()} />);

    const textarea = screen.getByPlaceholderText(/type a message/i);
    await user.type(textarea, 'Hello, AI!');

    const sendButton = screen.getByTestId('btn-send');
    await user.click(sendButton);

    await waitFor(() => {
      expect(onSend).toHaveBeenCalled();
    });
  });

  it('should call abortStream when clicking stop during streaming', async () => {
    const user = userEvent.setup();
    const { onAbort } = renderInputBar({
      isStreaming: true,
      canSend: false,
      canAbort: true,
    });

    const stopButton = screen.getByTestId('btn-stop');
    await user.click(stopButton);

    expect(onAbort).toHaveBeenCalled();
  });

  it('should keep textarea enabled when streaming', () => {
    renderInputBar({ isStreaming: true, canSend: false, canAbort: true });

    const textarea = screen.getByPlaceholderText(/type a message/i);
    // 流式输出时允许提前输入下一条消息
    expect(textarea).not.toBeDisabled();
  });
});
