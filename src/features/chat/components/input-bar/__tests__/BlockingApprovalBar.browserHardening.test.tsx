import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { BlockingApprovalBar } from '../BlockingApprovalBar';
import { approvalEventHandler } from '../../../plugins/events/approval';
import type { ChatStore } from '../../../core/types';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && typeof opts.source === 'string') return `${key}:${opts.source}`;
      if (opts && typeof opts.count === 'number') return `${key}:${opts.count}`;
      return key;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/features/workbench/core/workbenchBus', () => ({
  workbenchBus: { activate: vi.fn() },
}));

afterEach(() => cleanup());

describe('approval event & BlockingApprovalBar browser hardening (SEC-03 & SEC-04)', () => {
  it('forwards confidentialityTaint and batchSteps from tool_approval_request payload to store', () => {
    const setPendingApproval = vi.fn();
    const fakeStore = {
      sessionId: 'sess-1',
      pendingBlockingInteraction: null,
      setPendingApproval,
      clearPendingApproval: vi.fn(),
    } as unknown as ChatStore;

    approvalEventHandler.onStart(fakeStore, 'msg-1', {
      toolCallId: 'tc-1',
      toolName: 'builtin-browser_batch',
      arguments: { actions: [{ action: 'click', ref: 'e4', expected_name: '确认提交' }] },
      sensitivity: 'high',
      description: '批量浏览器操作',
      timeoutSeconds: 30,
      confidentialityTaint: 'workspace_file_read',
      batchSteps: ['1. click ref=e4 目标="确认提交"'],
    });

    expect(setPendingApproval).toHaveBeenCalledTimes(1);
    expect(setPendingApproval.mock.calls[0][0]).toMatchObject({
      toolCallId: 'tc-1',
      confidentialityTaint: 'workspace_file_read',
      batchSteps: ['1. click ref=e4 目标="确认提交"'],
    });
  });

  it('renders high-confidentiality egress warning and line-by-line batch steps in BlockingApprovalBar', () => {
    render(
      <BlockingApprovalBar
        sessionId="sess-1"
        interaction={{
          kind: 'tool_approval',
          toolCallId: 'tc-2',
          toolName: 'builtin-browser_batch',
          arguments: {
            actions: [
              { action: 'type', ref: 'e2', element: '搜索框', text: 'calculus' },
              { action: 'click', ref: 'e5', expected_name: '确认交卷' },
            ],
          },
          sensitivity: 'high',
          permissionPreset: 'relaxed',
          description: '批量浏览器操作',
          timeoutSeconds: 30,
          confidentialityTaint: 'note_read',
          batchSteps: [
            '1. type ref=e2 目标="搜索框" 内容="calculus"',
            '2. click ref=e5 目标="确认交卷"',
          ],
        }}
      />
    );

    const taintBanner = screen.getByTestId('approval-confidentiality-taint');
    expect(taintBanner.textContent).toContain('approval.confidentialityWarning:note_read');

    const stepsBox = screen.getByTestId('approval-batch-steps');
    expect(stepsBox.textContent).toContain('approval.batchStepsHeader:2');
    expect(stepsBox.textContent).toContain('1. type ref=e2 目标="搜索框"');
    expect(stepsBox.textContent).toContain('2. click ref=e5 目标="确认交卷"');
  });

  it('falls back to deriving target element names from arguments.actions when batchSteps is absent', () => {
    render(
      <BlockingApprovalBar
        sessionId="sess-1"
        interaction={{
          kind: 'tool_approval',
          toolCallId: 'tc-3',
          toolName: 'builtin-browser_batch',
          arguments: {
            actions: [
              { action: 'click', ref: 'e8', expected_name: '提交作业' },
            ],
          },
          sensitivity: 'high',
          permissionPreset: 'relaxed',
          description: '批量浏览器操作',
          timeoutSeconds: 30,
        }}
      />
    );

    const stepsBox = screen.getByTestId('approval-batch-steps');
    expect(stepsBox.textContent).toContain('1. click ref=e8 "提交作业"');
    expect(screen.queryByTestId('approval-confidentiality-taint')).toBeNull();
  });
});
