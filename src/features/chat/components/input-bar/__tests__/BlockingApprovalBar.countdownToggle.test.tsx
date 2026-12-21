import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

import { BlockingApprovalBar } from '../BlockingApprovalBar';
import type { ToolApprovalBlockingInteraction } from '../../../core/types/store';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

function createInteraction(timeoutSeconds = 15): ToolApprovalBlockingInteraction {
  return {
    kind: 'tool_approval',
    toolCallId: 'call-countdown-1',
    toolName: 'note_set',
    arguments: { noteId: 'n1' },
    sensitivity: 'high',
    description: 'Will replace note n1',
    timeoutSeconds,
  };
}

describe('BlockingApprovalBar host deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('keeps the host deadline while hovered or typing', () => {
    render(<BlockingApprovalBar interaction={createInteraction()} sessionId="sess-1" />);
    const timer = screen.getByRole('timer');
    expect(screen.queryByTestId('approval-countdown-toggle')).not.toBeInTheDocument();
    fireEvent.mouseEnter(timer);
    fireEvent.keyDown(timer, { key: 'Tab' });
    act(() => { vi.advanceTimersByTime(6000); });
    expect(timer).toHaveTextContent('9s');
  });

  it('restarts a fallback deadline only when the approval changes and cleans up on unmount', () => {
    const first = createInteraction();
    const { rerender, unmount } = render(<BlockingApprovalBar interaction={first} sessionId="sess-1" />);
    act(() => { vi.advanceTimersByTime(6000); });
    rerender(<BlockingApprovalBar interaction={{ ...first }} sessionId="sess-1" />);
    expect(screen.getByRole('timer')).toHaveTextContent('9s');

    const next = { ...first, toolCallId: 'call-countdown-2' };
    rerender(<BlockingApprovalBar interaction={next} sessionId="sess-1" />);
    expect(screen.getByRole('timer')).toHaveTextContent('15s');
    unmount();
    // Let jsdom dispatch the zero-delay selectionchange from the auto-focused button.
    act(() => { vi.advanceTimersByTime(0); });
    expect(vi.getTimerCount()).toBe(0);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resumes from the remaining host time and catches up when the tab reappears', () => {
    const interaction = { ...createInteraction(), expiresAt: Date.now() + 2300 };
    render(<BlockingApprovalBar interaction={interaction} sessionId="sess-1" />);
    expect(screen.getByRole('timer')).toHaveTextContent('3s');
    act(() => {
      vi.setSystemTime(Date.now() + 4000);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.queryByRole('timer')).not.toBeInTheDocument();
  });

  it('checks the absolute deadline even when timers and visibility events have not fired yet', () => {
    const interaction = { ...createInteraction(), expiresAt: Date.now() + 500 };
    render(<BlockingApprovalBar interaction={interaction} sessionId="sess-1" />);
    const approve = screen.getByRole('button', { name: '本次允许' });
    vi.setSystemTime(Date.now() + 501);
    fireEvent.click(approve);
    expect(invoke).not.toHaveBeenCalled();
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(approve).toBeDisabled();
  });
});
