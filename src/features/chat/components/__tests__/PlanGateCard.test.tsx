import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { PlanGateCard } from '../PlanGateCard';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

// react-i18next 走全局别名 mock（tests/ct/mocks/react-i18next.tsx），
// 解析真实 zh-CN 文案；下方查询按当前 locale 文案对齐。

describe('PlanGateCard', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  it('shows the exact planned action and keeps parameters collapsed without submitting', async () => {
    const { container } = render(<PlanGateCard sessionId="s" request={{
      planId: 'plan', toolCallId: 'call', toolName: 'builtin-workspace_file_move',
      summary: 'Execute this exact `builtin-workspace_file_move` call once', timeoutSeconds: 60,
      arguments: { source_path: '课程.md', destination_path: '归档/课程.md', expected_current_hash: 'opaque' },
    }} />);
    expect(screen.getByText('将把文件「课程.md」移至「归档/课程.md」')).toBeInTheDocument();
    expect(screen.getByText('本次确认仅授权这一次操作。')).toBeInTheDocument();
    expect(container.querySelector('pre')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: '拒绝' })).toHaveFocus());
    fireEvent.click(screen.getByRole('button', { name: '查看参数' }));
    expect(container.querySelector('pre')).toHaveTextContent('opaque');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('keeps a failed submission on the card until the user retries', async () => {
    invokeMock.mockRejectedValueOnce(new Error('offline'));
    render(<PlanGateCard sessionId="s" request={{
      planId: 'plan', toolCallId: 'call', toolName: 'write', summary: 'Save notes', timeoutSeconds: 60,
    }} />);
    const confirm = screen.getByRole('button', { name: /确认执行|Confirm/i });
    fireEvent.click(confirm);
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('invokes chat_v2_plan_gate_respond on confirm and keeps aria-busy', async () => {
    let resolveInvoke!: () => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInvoke = () => resolve(undefined);
        }),
    );
    const onResolved = vi.fn();

    render(
      <PlanGateCard
        sessionId="sess_1"
        request={{
          planId: 'plan_abc',
          toolCallId: 'call_1',
          toolName: 'builtin-note_delete',
          summary: 'Delete a note',
          timeoutSeconds: 60,
        }}
        onResolved={onResolved}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /确认执行|Confirm/i }));

    await waitFor(() => {
      expect(screen.getByTestId('plan-gate-card')).toHaveAttribute('aria-busy', 'true');
    });
    expect(screen.getByRole('button', { name: /确认执行|Confirm/i })).toBeDisabled();

    resolveInvoke();
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_plan_gate_respond', {
        sessionId: 'sess_1',
        planId: 'plan_abc',
        toolCallId: 'call_1',
        approved: true,
        reason: null,
      });
    });
    expect(onResolved).toHaveBeenCalledWith(true);
    // Stay busy until parent unmounts via plan_gate end event.
    expect(screen.getByTestId('plan-gate-card')).toHaveAttribute('aria-busy', 'true');
  });

  it('invokes reject without remember/global flags', async () => {
    render(
      <PlanGateCard
        sessionId="sess_1"
        request={{
          planId: 'plan_abc',
          toolCallId: 'call_1',
          toolName: 'builtin-note_delete',
          summary: 'Delete a note',
          timeoutSeconds: 60,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /拒绝|Reject/i }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_plan_gate_respond', {
        sessionId: 'sess_1',
        planId: 'plan_abc',
        toolCallId: 'call_1',
        approved: false,
        reason: 'user_rejected',
      });
    });
    const payload = invokeMock.mock.calls[0][1] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('remember');
    expect(payload).not.toHaveProperty('rememberSession');
    expect(payload).not.toHaveProperty('global_bypass');
  });

  it('renders as a non-modal region with a11y labels and live countdown', () => {
    render(
      <PlanGateCard
        sessionId="sess_1"
        request={{
          planId: 'plan_abc',
          toolCallId: 'call_1',
          toolName: 'builtin-note_delete',
          summary: 'Delete a note',
          timeoutSeconds: 60,
        }}
      />,
    );

    // 内联卡不再伪装成模态对话框：region 角色、无 aria-modal
    const region = screen.getByRole('region', { name: '确认执行计划' });
    expect(region).not.toHaveAttribute('aria-modal');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(region.getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getByTestId('plan-gate-countdown')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByRole('button', { name: /确认执行|Confirm/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /拒绝|Reject/i })).toBeInTheDocument();
  });

  it('moves initial focus into the card without a global Tab trap, and rejects on Escape', async () => {
    render(
      <PlanGateCard
        sessionId="sess_1"
        request={{
          planId: 'plan_abc',
          toolCallId: 'call_1',
          toolName: 'builtin-note_delete',
          summary: 'Delete a note',
          timeoutSeconds: 60,
        }}
      />,
    );

    const reject = screen.getByRole('button', { name: /拒绝|Reject/i });
    await waitFor(() => expect(reject).toHaveFocus());

    // 非模态：document 级 Tab 不被劫持（焦点保持原位，交给浏览器自然 Tab 序）
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(reject).toHaveFocus();

    // Escape 在卡片内按下时等同拒绝
    fireEvent.keyDown(reject, { key: 'Escape' });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'chat_v2_plan_gate_respond',
        expect.objectContaining({ approved: false, reason: 'user_rejected' }),
      );
    });
  });

  it('restores focus when the gate unmounts', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const { unmount } = render(
      <PlanGateCard
        sessionId="sess_1"
        request={{
          planId: 'plan_abc',
          toolCallId: 'call_1',
          toolName: 'builtin-note_delete',
          summary: 'Delete a note',
          timeoutSeconds: 60,
        }}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /拒绝|Reject/i })).toHaveFocus());

    unmount();
    await waitFor(() => expect(trigger).toHaveFocus());
    trigger.remove();
  });

  it('keeps counting down through interaction and rejects once at the deadline', async () => {
    vi.useFakeTimers();
    try {
      render(
        <PlanGateCard
          sessionId="sess_1"
          request={{
            planId: 'plan_pause',
            toolCallId: 'call_pause',
            toolName: 'builtin-note_delete',
            summary: 'Delete a note',
            timeoutSeconds: 3,
          }}
        />,
      );

      expect(screen.queryByTestId('plan-gate-countdown-toggle')).not.toBeInTheDocument();
      fireEvent.mouseEnter(screen.getByTestId('plan-gate-countdown'));
      act(() => { vi.advanceTimersByTime(1000); });
      expect(screen.getByTestId('plan-gate-countdown')).toHaveTextContent('2');
      await act(async () => { vi.advanceTimersByTime(3000); });
      expect(invokeMock).toHaveBeenCalledTimes(1);
      expect(invokeMock).toHaveBeenCalledWith('chat_v2_plan_gate_respond', {
        sessionId: 'sess_1',
        planId: 'plan_pause',
        toolCallId: 'call_pause',
        approved: false,
        reason: 'timeout',
      });
      expect(screen.queryByTestId('plan-gate-countdown-toggle')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an expired plan closed to keyboard decisions after a rejected timeout reply', async () => {
    vi.useFakeTimers();
    try {
      invokeMock.mockRejectedValueOnce(new Error('plan_gate_expired'));
      render(<PlanGateCard sessionId="sess_1" request={{
        planId: 'plan_expired', toolCallId: 'call_expired', toolName: 'example', summary: 'Plan', timeoutSeconds: 1,
      }} />);
      await act(async () => { vi.advanceTimersByTime(1100); });
      fireEvent.keyDown(screen.getByTestId('plan-gate-card'), { key: 'Escape' });
      expect(invokeMock).toHaveBeenCalledTimes(1);
      expect(invokeMock.mock.calls[0][1].reason).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a pending decision locked when the same plan receives a countdown update', async () => {
    const request = {
      planId: 'p5', toolCallId: 't5', toolName: 'example', summary: 'Plan', timeoutSeconds: 60, expiresAt: Date.now() + 60000,
    };
    let resolve!: () => void;
    invokeMock.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
    const view = render(<PlanGateCard sessionId="sess_1" request={request} />);
    fireEvent.click(screen.getByRole('button', { name: /确认执行|Confirm/i }));
    view.rerender(<PlanGateCard sessionId="sess_1" request={{ ...request, timeoutSeconds: 50 }} />);
    expect(screen.getByRole('button', { name: /拒绝|Reject/i })).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId('plan-gate-card'), { key: 'Escape' });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    await act(async () => { resolve(); });
  });

  it('hides the countdown toggle when timeoutSeconds <= 0', () => {
    render(
      <PlanGateCard
        sessionId="sess_1"
        request={{
          planId: 'plan_no_timeout',
          toolCallId: 'call_no_timeout',
          toolName: 'builtin-note_delete',
          summary: 'No timeout',
          timeoutSeconds: 0,
        }}
      />,
    );
    expect(screen.queryByTestId('plan-gate-countdown-toggle')).not.toBeInTheDocument();
  });
});
