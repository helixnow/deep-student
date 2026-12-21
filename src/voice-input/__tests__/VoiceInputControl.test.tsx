import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { VoiceInputControl } from '../VoiceInputControl';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) => {
      if (key === 'inputBar.voiceInput.button') return 'Voice input';
      if (typeof fallback === 'string') return fallback;
      if (fallback && typeof fallback === 'object' && typeof fallback.defaultValue === 'string') {
        return fallback.defaultValue;
      }
      return key;
    },
  }),
}));

function renderControl(overrides: Partial<React.ComponentProps<typeof VoiceInputControl>> = {}) {
  const props: React.ComponentProps<typeof VoiceInputControl> = {
    state: {
      phase: 'idle',
      elapsedMs: 0,
      hotkey: 'mod+shift+space',
      level: 0,
      errorCode: null,
    },
    disabled: false,
    onToggleRecording: vi.fn(),
    onStartHoldRecording: vi.fn(),
    onStopHoldRecording: vi.fn(),
    onCancelRecording: vi.fn(),
    ...overrides,
  };

  return render(<VoiceInputControl {...props} />);
}

describe('VoiceInputControl', () => {
  it('keeps transcription keyboard focusable, prevents duplicate starts and offers cancellation', () => {
    const onCancelRecording = vi.fn();
    const onToggleRecording = vi.fn();
    renderControl({
      state: { phase: 'transcribing', elapsedMs: 1200, level: 0, hotkey: 'mod+shift+space', errorCode: null },
      onCancelRecording, onToggleRecording,
    });
    const button = screen.getByRole('button', { name: /voice input/i });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('inputBar.voiceInput.transcribing');
    fireEvent.click(button);
    expect(onToggleRecording).not.toHaveBeenCalled();
    const cancel = screen.getByTestId('voice-input-cancel-btn');
    cancel.focus();
    fireEvent.click(cancel);
    expect(onCancelRecording).toHaveBeenCalledTimes(1);
    expect(button).toHaveFocus();
  });

  it('keeps the pressed button mounted and stops on release of the same pointer outside it', () => {
    vi.useFakeTimers();
    try {
      const actions = {
        onToggleRecording: vi.fn(),
        onStartHoldRecording: vi.fn(),
        onStopHoldRecording: vi.fn(),
        onCancelRecording: vi.fn(),
      };
      const { rerender } = renderControl(actions);
      const button = screen.getByRole('button', { name: /voice input/i });
      const pointer = (type: string, id: number) =>
        Object.assign(new Event(type, { bubbles: true }), { pointerId: id, pointerType: 'touch' });
      fireEvent(button, pointer('pointerdown', 7));
      vi.advanceTimersByTime(250);
      rerender(
        <VoiceInputControl
          {...actions}
          state={{ phase: 'recording', elapsedMs: 1000, hotkey: 'mod+shift+space', level: 0, errorCode: null }}
        />
      );
      expect(screen.getByRole('button', { name: /voice input/i })).toBe(button);
      fireEvent(document.body, pointer('pointerup', 9));
      expect(actions.onStopHoldRecording).not.toHaveBeenCalled();
      fireEvent(document.body, pointer('pointerup', 7));
      fireEvent(button, pointer('lostpointercapture', 7));
      expect(fireEvent.touchEnd(button)).toBe(false);
      expect(actions.onStopHoldRecording).toHaveBeenCalledTimes(1);
      expect(actions.onCancelRecording).not.toHaveBeenCalled();

      // 移出后没有合成 click，下一次真实点击仍须生效。
      fireEvent(button, pointer('pointerdown', 8));
      fireEvent(button, pointer('pointerup', 8));
      expect(fireEvent.touchEnd(button)).toBe(true);
      fireEvent.click(button, { detail: 1 });
      expect(actions.onToggleRecording).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards interrupted holds, including a press unmounted before its timer fires', () => {
    vi.useFakeTimers();
    try {
      const onStartHoldRecording = vi.fn();
      const onStopHoldRecording = vi.fn();
      const onCancelRecording = vi.fn();
      const { unmount } = renderControl({ onStartHoldRecording, onStopHoldRecording, onCancelRecording });
      const button = screen.getByRole('button', { name: /voice input/i });
      fireEvent.pointerDown(button);
      vi.advanceTimersByTime(250);
      fireEvent.pointerCancel(button);
      fireEvent.pointerUp(button);
      expect(onCancelRecording).toHaveBeenCalledTimes(1);
      expect(onStopHoldRecording).not.toHaveBeenCalled();

      fireEvent.pointerDown(button);
      unmount();
      vi.advanceTimersByTime(250);
      expect(onStartHoldRecording).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers cancellation while waiting for microphone access', () => {
    const onCancelRecording = vi.fn();
    renderControl({
      state: { phase: 'idle', awaitingMicrophone: true, elapsedMs: 0, hotkey: 'mod+shift+space', level: 0, errorCode: null },
      onCancelRecording,
    });
    expect(screen.getByRole('button', { name: /voice input/i })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('voice-input-cancel-btn')).toBeEnabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancelRecording).toHaveBeenCalledTimes(1);
  });

  it('renders idle, recording, transcribing, disabled, and error states', () => {
    const { rerender } = renderControl();
    expect(screen.getByRole('button', { name: /voice input/i })).toHaveAttribute('data-phase', 'idle');

    rerender(
      <VoiceInputControl
        state={{ phase: 'recording', elapsedMs: 1500, hotkey: 'mod+shift+space', level: 0.42, errorCode: null }}
        disabled={false}
        onToggleRecording={vi.fn()}
        onStartHoldRecording={vi.fn()}
        onStopHoldRecording={vi.fn()}
        onCancelRecording={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: /voice input/i })).toHaveAttribute('data-phase', 'recording');
    expect(screen.getByText('00:01')).toBeInTheDocument();

    rerender(
      <VoiceInputControl
        state={{ phase: 'transcribing', elapsedMs: 1500, hotkey: 'mod+shift+space', level: 0, errorCode: null }}
        disabled={false}
        onToggleRecording={vi.fn()}
        onStartHoldRecording={vi.fn()}
        onStopHoldRecording={vi.fn()}
        onCancelRecording={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: /voice input/i })).toHaveAttribute('data-phase', 'transcribing');

    rerender(
      <VoiceInputControl
        state={{ phase: 'idle', elapsedMs: 0, hotkey: 'mod+shift+space', level: 0, errorCode: 'network' }}
        disabled={true}
        onToggleRecording={vi.fn()}
        onStartHoldRecording={vi.fn()}
        onStopHoldRecording={vi.fn()}
        onCancelRecording={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: /voice input/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /voice input/i })).toHaveAttribute('data-error', 'network');
  });

  it('toggles on click, supports hold-to-talk after the press threshold, and lets Esc cancel recording', () => {
    vi.useFakeTimers();
    const onToggleRecording = vi.fn();
    const onStartHoldRecording = vi.fn();
    const onStopHoldRecording = vi.fn();
    const onCancelRecording = vi.fn();

    renderControl({
      state: { phase: 'recording', elapsedMs: 2200, hotkey: 'mod+shift+space', level: 0.6, errorCode: null },
      onToggleRecording,
      onStartHoldRecording,
      onStopHoldRecording,
      onCancelRecording,
    });

    const button = screen.getByRole('button', { name: /voice input/i });
    fireEvent.click(button);
    fireEvent.pointerDown(button);
    vi.advanceTimersByTime(250);
    fireEvent.pointerUp(button);
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onToggleRecording).toHaveBeenCalledTimes(1);
    expect(onStartHoldRecording).toHaveBeenCalledTimes(1);
    expect(onStopHoldRecording).toHaveBeenCalledTimes(1);
    expect(onCancelRecording).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('protects touch hold-to-talk with touch-none/select-none/pointerCapture and renders an inline cancel button while recording', () => {
    vi.useFakeTimers();
    const onStartHoldRecording = vi.fn();
    const onStopHoldRecording = vi.fn();
    const onCancelRecording = vi.fn();

    renderControl({
      state: { phase: 'recording', elapsedMs: 1200, hotkey: 'mod+shift+space', level: 0.5, errorCode: null },
      onStartHoldRecording,
      onStopHoldRecording,
      onCancelRecording,
    });

    const recordButton = screen.getByRole('button', { name: /voice input/i });
    expect(recordButton.className).toContain('touch-none');
    expect(recordButton.className).toContain('select-none');
    expect(recordButton.className).toContain('[-webkit-touch-callout:none]');

    const setPointerCapture = vi.fn();
    const hasPointerCapture = vi.fn().mockReturnValue(true);
    const releasePointerCapture = vi.fn();
    recordButton.setPointerCapture = setPointerCapture;
    recordButton.hasPointerCapture = hasPointerCapture;
    recordButton.releasePointerCapture = releasePointerCapture;

    const pointerDownEvent = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(pointerDownEvent, 'pointerId', { value: 7 });
    Object.defineProperty(pointerDownEvent, 'pointerType', { value: 'touch' });
    fireEvent(recordButton, pointerDownEvent);
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    vi.advanceTimersByTime(250);
    expect(onStartHoldRecording).toHaveBeenCalledTimes(1);

    // 捕获指针后 pointerleave 不误断录音
    const pointerLeaveEvent = new Event('pointerleave', { bubbles: false, cancelable: true });
    Object.defineProperty(pointerLeaveEvent, 'pointerId', { value: 7 });
    Object.defineProperty(pointerLeaveEvent, 'pointerType', { value: 'touch' });
    fireEvent(recordButton, pointerLeaveEvent);
    expect(onStopHoldRecording).not.toHaveBeenCalled();

    // 点击取消按钮直接取消录音
    const cancelBtn = screen.getByTestId('voice-input-cancel-btn');
    fireEvent.click(cancelBtn);
    expect(onCancelRecording).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
