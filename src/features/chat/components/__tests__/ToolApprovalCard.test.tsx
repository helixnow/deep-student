import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToolApprovalCard, type ApprovalRequestData } from '../ToolApprovalCard';

vi.mock('@/mcp/builtinMcpServer', () => ({
  getToolDisplayNameKey: vi.fn(() => null),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

import { invoke } from '@tauri-apps/api/core';

const invokeMock = vi.mocked(invoke);

const baseRequest: ApprovalRequestData = {
  toolCallId: 'call-1',
  toolName: 'tools.template_fork',
  arguments: { foo: 'bar' },
  sensitivity: 'medium',
  description: 'test description',
  timeoutSeconds: 60,
  resolvedStatus: 'approved',
};

describe('ToolApprovalCard', () => {
  it('applies blurred background styles to approval container', () => {
    const { container } = render(
      <ToolApprovalCard
        request={baseRequest}
        sessionId="session-1"
      />
    );

    const root = container.firstElementChild;
    expect(root).not.toBeNull();
    expect(root?.className).toContain('backdrop-blur-md');
    expect(root?.className).toContain('bg-warning/10');
  });

  it('does not render a leading shield icon next to the approval title', () => {
    render(
      <ToolApprovalCard
        request={baseRequest}
        sessionId="session-1"
      />
    );

    const title = screen.getByText('工具执行确认');
    const titleElement = title.closest('h3');
    expect(titleElement).not.toBeNull();
    expect(titleElement?.querySelector('svg')).toBeNull();
  });

  describe('reject reason flow', () => {
    let pendingRequest: ApprovalRequestData;

    beforeEach(() => {
      vi.clearAllMocks();
      pendingRequest = { ...baseRequest, toolCallId: 'call-pending', resolvedStatus: undefined };
    });

    it('keeps a pending decision locked across remount and permits retry only after failure', async () => {
      let fail!: (error: Error) => void;
      invokeMock.mockImplementationOnce(() => new Promise<never>((_, reject) => { fail = reject; }));
      const card = <ToolApprovalCard request={pendingRequest} sessionId="return" />;
      const first = render(card);
      const approve = () => screen.getByRole('button', { name: '本次允许' });
      fireEvent.click(approve());
      first.unmount();
      render(card);
      expect(approve()).toBeDisabled();
      fireEvent.click(approve());
      expect(invokeMock).toHaveBeenCalledTimes(1);
      await act(async () => fail(new Error('offline')));
      expect(approve()).toBeEnabled();
      await act(async () => { fireEvent.click(approve()); });
      expect(invokeMock).toHaveBeenCalledTimes(2);
    });

    it('isolates consecutive sessions with the same call ID even if an older reply succeeds late', async () => {
      let finish!: () => void;
      invokeMock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const { rerender } = render(<ToolApprovalCard request={pendingRequest} sessionId="first" />);
      const first = screen.getByRole('button', { name: '本次允许' });
      fireEvent.click(first);
      const next = { ...pendingRequest, arguments: { foo: 'next' } };
      rerender(<ToolApprovalCard request={next} sessionId="second" />);
      await act(async () => finish());
      expect(screen.getByRole('button', { name: '本次允许' })).toBeEnabled();
      fireEvent.click(first);
      expect(invokeMock).toHaveBeenCalledTimes(1);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '本次允许' })); });
      expect(invokeMock).toHaveBeenLastCalledWith('chat_v2_tool_approval_respond',
        expect.objectContaining({ sessionId: 'second', arguments: next.arguments }));
    });

    it('opens inline reason input on reject click without sending', () => {
      render(<ToolApprovalCard request={pendingRequest} sessionId="session-1" />);

      fireEvent.click(screen.getByRole('button', { name: '本次拒绝' }));

      expect(invokeMock).not.toHaveBeenCalled();
      expect(
        screen.getByPlaceholderText('可选：告诉 AI 为什么拒绝或希望它怎么做'),
      ).toBeInTheDocument();
    });

    it('submits rejection with custom reason on Enter', async () => {
      render(<ToolApprovalCard request={pendingRequest} sessionId="session-1" />);

      fireEvent.click(screen.getByRole('button', { name: '本次拒绝' }));
      const input = screen.getByPlaceholderText('可选：告诉 AI 为什么拒绝或希望它怎么做');
      fireEvent.change(input, { target: { value: '不要覆盖这个模板' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          'chat_v2_tool_approval_respond',
          expect.objectContaining({
            sessionId: 'session-1',
            toolCallId: 'call-pending',
            approved: false,
            reason: '不要覆盖这个模板',
          })
        );
      });
    });

    it('rejects immediately with sentinel reason via the direct-reject button', async () => {
      render(<ToolApprovalCard request={pendingRequest} sessionId="session-1" />);

      fireEvent.click(screen.getByRole('button', { name: '本次拒绝' }));
      fireEvent.click(screen.getByRole('button', { name: '直接拒绝' }));

      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          'chat_v2_tool_approval_respond',
          expect.objectContaining({
            approved: false,
            reason: 'user_rejected',
          })
        );
      });
    });
  });

  describe('resolved reason display', () => {
    it('shows the user-written reason on a rejected card', () => {
      render(
        <ToolApprovalCard
          request={{ ...baseRequest, resolvedStatus: 'rejected', resolvedReason: '请先备份再执行' }}
          sessionId="session-1"
        />
      );

      expect(screen.getByText(/请先备份再执行/)).toBeInTheDocument();
    });

    it('hides the sentinel user_rejected reason on a rejected card', () => {
      render(
        <ToolApprovalCard
          request={{ ...baseRequest, resolvedStatus: 'rejected', resolvedReason: 'user_rejected' }}
          sessionId="session-1"
        />
      );

      expect(screen.queryByText(/user_rejected/)).not.toBeInTheDocument();
    });
  });
});
