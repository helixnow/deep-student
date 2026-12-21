import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaCitationBadge, clearMediaResourceNameCache } from '../MediaCitationBadge';
import { QbankCitationBadge } from '../QbankCitationBadge';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { QBANK_FOCUS_EVENT } from '@/events/examQuestionFocus';
import { CHAT_PANEL_PDF_FOCUS_SCOPE } from '../../pages/chatPdfFocus';

const { invoke, getHost } = vi.hoisted(() => ({ invoke: vi.fn(), getHost: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/shared/workbenchHost', () => ({ getWorkbenchHostBridge: getHost }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  clearMediaResourceNameCache();
  vi.resetAllMocks();
});

describe('media identity and recovery', () => {
  it('shares concurrent name reads but rechecks after reopening or losing access', async () => {
    invoke.mockResolvedValueOnce({ name: 'before.mp4' }).mockRejectedValueOnce(new Error('access denied'))
      .mockResolvedValueOnce({ title: 'after.mp4' });
    const item = <MediaCitationBadge resourceId="file_1" seconds={0} />;
    const view = render(<>{item}{item}</>);
    expect(await screen.findAllByText('before.mp4')).toHaveLength(2);
    expect(invoke).toHaveBeenCalledOnce();
    view.unmount();
    const denied = render(item);
    await act(async () => {});
    expect(screen.queryByText('before.mp4')).not.toBeInTheDocument();
    expect(screen.getByRole('button')).toHaveAccessibleName(/00:00/);
    denied.unmount();
    render(item);
    expect(await screen.findByText('after.mp4')).toBeInTheDocument();
  });

  it('never labels a new timestamp with a stale file name, including out-of-order reads', async () => {
    let resolvePending!: (node: {name: string}) => void;
    invoke.mockResolvedValueOnce({ name: 'a.mp4' })
      .mockReturnValueOnce(new Promise(resolve => { resolvePending = resolve; }))
      .mockResolvedValueOnce({ name: 'c.mp4' });
    const view = render(<MediaCitationBadge resourceId="file_a" seconds={10} />);
    expect(await screen.findByText('a.mp4')).toBeTruthy();
    view.rerender(<MediaCitationBadge resourceId="file_b" seconds={60} />);
    expect(screen.getByRole('button')).not.toHaveAccessibleName(/a\.mp4/);
    view.rerender(<MediaCitationBadge resourceId="file_c" seconds={3610} />);
    expect(await screen.findByText('c.mp4')).toBeTruthy();
    await act(async () => resolvePending({ name: 'b.mp4' }));
    expect(screen.getByRole('button')).toHaveAccessibleName(/c\.mp4/);
    expect(screen.getByText('1:00:10')).toBeTruthy();
  });
});

describe('question citation focus', () => {
  const previews = vi.fn();
  const focus = vi.fn();
  const onFocus = (event: Event) => focus((event as CustomEvent).detail);
  const onPreview = (event: Event) => previews((event as CustomEvent).detail);

  beforeEach(() => {
    vi.useFakeTimers();
    return registerEventEntries([
      { target: 'window', type: QBANK_FOCUS_EVENT, listener: onFocus },
      { target: 'window', type: 'CHAT_OPEN_ATTACHMENT_PREVIEW', listener: onPreview },
    ]);
  });

  function advance(ms: number) {
    act(() => vi.advanceTimersByTime(ms));
  }

  it('allows only the newest click to focus the chat panel and stops on acknowledgement', async () => {
    render(<>
      <QbankCitationBadge sessionId="exam_a" title="同名卷" targetId="q_old" />
      <QbankCitationBadge sessionId="exam_a" title="同名卷" targetId="qgroup_new" />
    </>);
    const [a, b] = screen.getAllByRole('button');
    fireEvent.click(a);
    advance(250);
    fireEvent.click(b);
    advance(250);
    expect(previews).toHaveBeenCalledTimes(2);
    expect(focus.mock.calls[1][0]).toMatchObject({
      targetResourceId: 'exam_a', targetScopeId: CHAT_PANEL_PDF_FOCUS_SCOPE, groupId: 'qgroup_new',
    });
    expect(focus.mock.calls[1][0].questionId).toBeUndefined();
    focus.mock.calls[1][0].acknowledge({ handled: true });
    advance(5000);
    expect(focus).toHaveBeenCalledTimes(2);
    expect(b).toHaveAccessibleName(/qgroup_new/);
  });

  it('cancels retries on switch, unrelated attachment open, or unmount', async () => {
    const item = (id: string) => <QbankCitationBadge sessionId={id} targetId="q_1" />;
    const view = render(item('exam_a'));
    fireEvent.click(screen.getByRole('button'));
    view.rerender(item('exam_b'));
    advance(300);
    fireEvent.click(screen.getByRole('button'));
    window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', { detail: { id: 'note_1', type: 'note' } }));
    advance(300);
    fireEvent.click(screen.getByRole('button'));
    document.dispatchEvent(new CustomEvent('media-ref:open', { detail: { resourceId: 'file_other', seconds: 0 } }));
    advance(300);
    fireEvent.click(screen.getByRole('button'));
    view.unmount();
    advance(5500);
    expect(focus).not.toHaveBeenCalled();
  });

  it('opens only the exam workspace on desktop and does not constrain its focus to the classic panel', async () => {
    const launch = vi.fn(() => 'window_exam');
    getHost.mockReturnValue({ isEnabled: () => true, launch });
    render(<QbankCitationBadge sessionId="exam_a" title="卷" targetId="q_1" />);
    fireEvent.click(screen.getByRole('button'));
    advance(250);
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ typeId: 'exam', instanceKey: 'exam_a' }));
    expect(previews).not.toHaveBeenCalled();
    expect(focus.mock.calls[0][0]).toMatchObject({ questionId: 'q_1', targetResourceId: 'exam_a' });
    expect(focus.mock.calls[0][0].targetScopeId).toBeUndefined();
  });

  it('shows a recoverable failure after no acknowledgement and clears it on a successful retry', async () => {
    render(<QbankCitationBadge sessionId="exam_a" targetId="q_missing" />);
    fireEvent.click(screen.getByRole('button'));
    advance(5600);
    expect(screen.getByRole('status')).toHaveTextContent('找不到目标题目');
    focus.mockImplementation(detail => detail.acknowledge({ handled: true }));
    fireEvent.click(screen.getByRole('button'));
    advance(6000);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
