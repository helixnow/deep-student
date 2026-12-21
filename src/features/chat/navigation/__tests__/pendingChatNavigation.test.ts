import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestChatSessionNavigation as requestFromShell } from '@/shared/pendingChatNavigation';
import {
  awaitChatPrefillRender,
  confirmChatPrefillRender,
  takeNewSessionPrefill,
  invalidatePendingChatNavigation,
  isChatPageReady,
  markChatPageReady,
  peekPendingChatNavigation,
  peekPendingChatPrefill,
  requestChatPrefill,
  requestChatNewSession,
  requestChatSessionNavigation,
  resetChatNavigationHandshakeForTest,
} from '../pendingChatNavigation';

describe('pendingChatNavigation', () => {
  beforeEach(() => {
    resetChatNavigationHandshakeForTest();
  });

  afterEach(() => {
    resetChatNavigationHandshakeForTest();
  });

  it('withdraws a cold request and never replays or confirms it after abort', () => {
    const controller = new AbortController();
    const result = vi.fn();
    requestChatNewSession({ content: 'A', signal: controller.signal, onPrefillResult: result });
    controller.abort();
    expect(peekPendingChatNavigation()).toBeNull();
    markChatPageReady();
    expect(takeNewSessionPrefill()).toBeNull();
    expect(result.mock.calls).toEqual([[false]]);
  });

  it('cancels claimed requests and acknowledges only the latest matching render once', () => {
    const result = vi.fn();
    requestChatNewSession({ content: 'A', onPrefillResult: result });
    const old = takeNewSessionPrefill()!;
    requestChatNewSession({ content: 'B', onPrefillResult: result });
    expect(old.signal?.aborted).toBe(true);
    const latest = takeNewSessionPrefill()!;
    awaitChatPrefillRender('new', latest);
    awaitChatPrefillRender('old', old);
    old.onPrefillResult?.(false);
    confirmChatPrefillRender('old', 'B');
    confirmChatPrefillRender('new', 'A');
    expect(result.mock.calls).toEqual([[false]]);
    confirmChatPrefillRender('new', 'B');
    confirmChatPrefillRender('new', 'B');
    invalidatePendingChatNavigation();
    expect(result.mock.calls).toEqual([[false], [true, 'new']]);
  });

  it('requires an explicit attachment intent and identifies its target even for an unchanged empty input', () => {
    const result = vi.fn();
    requestChatNewSession({ content: '', onPrefillResult: result });
    expect(takeNewSessionPrefill()).toBeNull();
    expect(result.mock.calls).toEqual([[false]]);
    requestChatNewSession({ content: '', attachmentOnly: true, onPrefillResult: result });
    const request = takeNewSessionPrefill()!;
    awaitChatPrefillRender('selected', request);
    expect(result.mock.calls).toEqual([[false], [true, 'selected']]);
    confirmChatPrefillRender('selected', '');
    awaitChatPrefillRender('other', request);
    expect(result).toHaveBeenCalledTimes(2);
  });

  it('fails a missing composer once and ignores a late render', () => {
    vi.useFakeTimers();
    try {
      const result = vi.fn();
      requestChatNewSession({ content: 'A', onPrefillResult: result });
      awaitChatPrefillRender('D', takeNewSessionPrefill()!);
      vi.advanceTimersByTime(30_000);
      confirmChatPrefillRender('D', 'A');
      expect(result.mock.calls).toEqual([[false]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('notifies the shell immediately and replays a cold session navigation at ready', () => {
    const received = vi.fn();
    window.addEventListener('navigate-to-session', received);
    try {
      const target = { messageId: 'msg_2', query: '光合作用' };
      requestFromShell('sess_cold', target);

      expect(received).toHaveBeenCalledOnce();
      expect(peekPendingChatNavigation()).toEqual({
        kind: 'session',
        sessionId: 'sess_cold',
        target,
      });

      const release = markChatPageReady();
      expect(received).toHaveBeenCalledTimes(2);
      expect(received.mock.calls[1][0].detail).toEqual({ sessionId: 'sess_cold', target });
      expect(peekPendingChatNavigation()).toBeNull();
      expect(isChatPageReady()).toBe(true);

      release();
      release();
      expect(isChatPageReady()).toBe(false);
    } finally {
      window.removeEventListener('navigate-to-session', received);
    }
  });

  it('keeps a pending draft for the same target only, including a second search in that chat', () => {
    requestChatSessionNavigation('physics');
    requestChatPrefill('力学材料', false, { appendToDraft: true });
    requestChatSessionNavigation('physics', { query: '速度', messageId: 'm_a' });
    expect(peekPendingChatPrefill()?.content).toBe('力学材料');
    requestChatSessionNavigation('chemistry');
    expect(peekPendingChatPrefill()).toBeNull();
    requestChatPrefill('化学材料', false, { appendToDraft: true });
    expect(peekPendingChatPrefill()?.content).toBe('化学材料');
  });

  it('keeps only the latest cold navigation intent', () => {
    const sessionIds: string[] = [];
    const listener = (event: Event) => {
      sessionIds.push((event as CustomEvent<{ sessionId: string }>).detail.sessionId);
    };
    window.addEventListener('navigate-to-session', listener);
    try {
      requestChatSessionNavigation('sess_old');
      requestChatSessionNavigation('sess_latest');
      expect(peekPendingChatNavigation()).toEqual({
        kind: 'session',
        sessionId: 'sess_latest',
      });

      markChatPageReady();
      expect(sessionIds).toEqual(['sess_old', 'sess_latest', 'sess_latest']);
    } finally {
      window.removeEventListener('navigate-to-session', listener);
    }
  });

  it('replays a cold new-session request once after the shell event', () => {
    const received = vi.fn();
    window.addEventListener('CHAT_NEW_SESSION', received);
    try {
      requestChatNewSession();
      expect(received).toHaveBeenCalledOnce();
      expect(peekPendingChatNavigation()).toEqual({ kind: 'new-session' });

      markChatPageReady();
      expect(received).toHaveBeenCalledTimes(2);
      expect(peekPendingChatNavigation()).toBeNull();
    } finally {
      window.removeEventListener('CHAT_NEW_SESSION', received);
    }
  });

  it('dispatches ready navigation once and allows manual selection to cancel pending work', () => {
    const received = vi.fn();
    window.addEventListener('navigate-to-session', received);
    try {
      const release = markChatPageReady();
      requestChatSessionNavigation('sess_ready');
      expect(received).toHaveBeenCalledOnce();
      expect(peekPendingChatNavigation()).toBeNull();
      release();

      requestChatSessionNavigation('sess_cancelled');
      invalidatePendingChatNavigation();
      markChatPageReady();
      expect(received).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener('navigate-to-session', received);
    }
  });
});
