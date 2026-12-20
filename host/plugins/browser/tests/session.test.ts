import { describe, expect, it } from 'vitest';
import {
  boundSharedTitle, BrowserSession, defaultOpenSessionOptions, MAX_HISTORY,
  MAX_SHARED_TITLE_CHARS, sanitizeSharedOrigin, USER_TAKEOVER_BLOCK_SECS,
} from '../src/session.ts';

function session(): BrowserSession {
  return new BrowserSession('bs_1', 'https://a.example/', '/tmp/p');
}

describe('dstu-browser/src/browser/session.rs::tests', () => {
  it('history_back_forward', () => {
    const s = session();
    s.pushUrl('https://b.example/', null);
    s.pushUrl('https://c.example/', null);
    expect(s.canGoBack()).toBe(true);
    expect(s.canGoForward()).toBe(false);
    expect(s.goBack()).toBe('https://b.example/');
    expect(s.canGoForward()).toBe(true);
    expect(s.goForward()).toBe('https://c.example/');
  });

  it('push_truncates_forward_stack', () => {
    const s = session();
    s.pushUrl('https://b.example/', null);
    s.pushUrl('https://c.example/', null);
    s.goBack();
    s.pushUrl('https://d.example/', null);
    expect(s.history.length).toBe(3);
    expect(s.url).toBe('https://d.example/');
    expect(s.canGoForward()).toBe(false);
  });

  it('user_takeover_is_persistent_until_explicit_resume_agent_control', () => {
    const t0 = new Date('2026-12-01T12:00:00.000Z');
    const s = new BrowserSession('bs_1', 'https://a.example/', '/tmp/p', 'chat-1', null, t0);
    expect(s.controlMode).toBe('user');
    expect(s.isBlockedByUserTakeover(t0)).toBe(false);

    s.setControlMode('agent', t0);
    expect(s.controlMode).toBe('agent');

    s.takeOver(t0, 'password_blocked');
    expect(s.controlMode).toBe('user');
    expect(s.userTakeoverAt).toEqual(t0);
    expect(s.isBlockedByUserTakeover(t0)).toBe(true);

    // Direct setControlMode('agent') cannot bypass USER_TAKEOVER without explicit resume.
    expect(() => s.setControlMode('agent', t0)).toThrow(/explicit resume required/);
    expect(s.isBlockedByUserTakeover(t0)).toBe(true);

    // Elapsed time (14s, 16s > USER_TAKEOVER_BLOCK_SECS, 60s, 600s) and page load never release USER_TAKEOVER.
    expect(s.isBlockedByUserTakeover(new Date(t0.getTime() + 14_000))).toBe(true);
    expect(s.isBlockedByUserTakeover(new Date(t0.getTime() + (USER_TAKEOVER_BLOCK_SECS + 1) * 1000))).toBe(true);
    expect(s.isBlockedByUserTakeover(new Date(t0.getTime() + 60_000))).toBe(true);
    expect(s.isBlockedByUserTakeover(new Date(t0.getTime() + 600_000))).toBe(true);
    s.markLoaded('https://sso.example/callback', new Date(t0.getTime() + 65_000));
    expect(s.isBlockedByUserTakeover(new Date(t0.getTime() + 65_000))).toBe(true);

    // Explicit resumeAgentControl releases USER_TAKEOVER and restores agent control.
    const handoff = s.resumeAgentControl(new Date(t0.getTime() + 70_000));
    expect(handoff).toMatchObject({
      browserSessionId: 'bs_1',
      chatSessionId: 'chat-1',
      reason: 'password_blocked',
    });
    expect(s.controlMode).toBe('agent');
    expect(s.userTakeoverAt).toBeNull();
    expect(s.isBlockedByUserTakeover(new Date(t0.getTime() + 70_000))).toBe(false);
  });

  it('takeover_notice_latch_survives_resume_until_consumed', () => {
    const s = session();
    expect(s.takeoverNoticePending).toBe(false);
    expect(s.consumeTakeoverNotice()).toBe(false);

    s.takeOver();
    expect(s.takeoverNoticePending).toBe(true);
    expect(s.isBlockedByUserTakeover(new Date(Date.now() + 120_000))).toBe(true);

    s.resumeAgentControl();
    expect(s.takeoverNoticePending).toBe(true);
    expect(s.consumeTakeoverNotice()).toBe(true);
    expect(s.consumeTakeoverNotice()).toBe(false);
  });

  it('sanitizes shared origins, bounds titles, and invalidates user_tab grants on tab switch or origin change', () => {
    expect(sanitizeSharedOrigin('https://user:secret@portal.edu:8443/course/1?token=abc#sec')).toBe(
      'https://portal.edu:8443',
    );
    expect(sanitizeSharedOrigin('about:blank')).toBe('about:blank');
    expect(sanitizeSharedOrigin('javascript:alert(1)')).toBeNull();
    expect(sanitizeSharedOrigin('file:///etc/passwd')).toBeNull();

    const noisyTitle = `  Linear\u0000Algebra\n\tWeek 3 ${'x'.repeat(200)}`;
    const bounded = boundSharedTitle(noisyTitle);
    expect(bounded.startsWith('Linear Algebra Week 3 ')).toBe(true);
    expect([...bounded].length).toBe(MAX_SHARED_TITLE_CHARS);

    const s = session();
    const epochBefore = s.refEpoch;
    const grant = s.setShareGrant({
      kind: 'user_tab',
      chatSessionId: 'chat-1',
      tabId: 'tab-1',
      origin: 'https://a.example',
      title: 'Course Portal',
    });
    expect(grant.refEpoch).toBeGreaterThan(epochBefore);
    expect(s.sharedTab?.tabId).toBe('tab-1');

    // Same tab + same origin path navigation preserves user_tab grant.
    expect(s.invalidateUserShareOnTabOrOriginChange('tab-1', 'https://a.example/unit-2')).toBe('none');
    expect(s.sharedTab).not.toBeNull();

    // Active tab switch immediately invalidates user_tab grant and bumps refEpoch.
    const epochBeforeSwitch = s.refEpoch;
    expect(s.invalidateUserShareOnTabOrOriginChange('tab-2', 'https://a.example/unit-2')).toBe('tab_changed');
    expect(s.sharedTab).toBeNull();
    expect(s.refEpoch).toBeGreaterThan(epochBeforeSwitch);

    // Re-share and test cross-origin invalidation.
    s.setShareGrant({
      kind: 'user_tab',
      chatSessionId: 'chat-1',
      tabId: 'tab-2',
      origin: 'https://a.example',
      title: 'Course Portal',
    });
    expect(s.invalidateUserShareOnTabOrOriginChange('tab-2', 'https://other.example/login')).toBe('origin_changed');
    expect(s.sharedTab).toBeNull();
  });
});

describe('browser session helpers', () => {
  it('caps history at MAX_HISTORY and keeps the newest entries', () => {
    const s = session();
    for (let index = 0; index < MAX_HISTORY + 5; index += 1) s.pushUrl(`https://n${index}.example/`);
    expect(s.history.length).toBe(MAX_HISTORY);
    expect(s.history.at(-1)!.url).toBe(`https://n${MAX_HISTORY + 4}.example/`);
    expect(s.historyIndex).toBe(MAX_HISTORY - 1);
  });

  it('produces the camelCase snapshot with RFC3339 timestamps', () => {
    // AutoSi omits a zero fraction. Exercise both formats without racing the wall clock.
    const created = new Date('2026-12-20T07:59:40.000Z');
    const s = new BrowserSession('bs_1', 'https://a.example/', '/tmp/p', null, null, created);
    s.setTitle('A');
    s.markLoaded(null, new Date('2026-12-20T07:59:40.123Z'));
    const snapshot = s.snapshot();
    expect(snapshot).toMatchObject({
      id: 'bs_1', label: 'browser-content', title: 'A', url: 'https://a.example/',
      canGoBack: false, canGoForward: false, loading: false, alive: true,
      controlMode: 'user', historyIndex: 0, historyLen: 1,
      chatSessionId: null, profilePath: '/tmp/p',
      userTakeover: false, sharedTab: null, pendingHandoff: null,
    });
    expect(snapshot.createdAt).toBe('2026-12-20T07:59:40+00:00');
    expect(snapshot.updatedAt).toBe('2026-12-20T07:59:40.123+00:00');
    s.markClosed();
    expect(s.snapshot()).toMatchObject({ alive: false, loading: false });
    expect(defaultOpenSessionOptions()).toEqual({
      url: '', displayName: null, chatSessionId: null, width: null, height: null,
      focused: true, reuseExisting: true, fromAgent: false,
    });
  });
});
