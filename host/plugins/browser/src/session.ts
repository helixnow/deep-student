// Port of dstu-browser/src/browser/session.rs: in-memory single browser session.
// Window creation itself belongs to the native shell and is not ported here.

import { formatTimestamp } from './time.ts';

export const MAX_HISTORY = 50;
export const USER_TAKEOVER_BLOCK_SECS = 15;
export const BROWSER_CONTENT_LABEL = 'browser-content';
export const MAX_SHARED_TITLE_CHARS = 160;

export type ControlMode = 'user' | 'agent';

export interface OpenSessionOptions {
  url: string;
  displayName: string | null;
  chatSessionId: string | null;
  width: number | null;
  height: number | null;
  focused: boolean | null;
  reuseExisting: boolean | null;
  fromAgent: boolean | null;
}
export function defaultOpenSessionOptions(): OpenSessionOptions {
  return {
    url: '', displayName: null, chatSessionId: null, width: null, height: null,
    focused: true, reuseExisting: true, fromAgent: false,
  };
}

export interface HistoryEntry {
  url: string;
  title: string;
  visitedAt: Date;
}

export interface BrowserSharedTabState {
  kind: 'user_tab' | 'agent_session';
  chatSessionId: string;
  browserSessionId: string;
  tabId: string;
  origin: string;
  title: string;
  grantedAt: string;
  refEpoch: number;
}

export interface BrowserPendingHandoffState {
  handoffId: string;
  browserSessionId: string;
  chatSessionId: string | null;
  messageId: string | null;
  variantId: string | null;
  blockId: string | null;
  toolCallId: string | null;
  tabId: string | null;
  origin: string | null;
  reason: string;
  createdAt: string;
}

export interface BrowserSessionState {
  id: string;
  label: string;
  title: string;
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  alive: boolean;
  controlMode: ControlMode;
  historyIndex: number;
  historyLen: number;
  chatSessionId: string | null;
  profilePath: string;
  createdAt: string;
  updatedAt: string;
  userTakeover?: boolean;
  takeoverReason?: string | null;
  activeTabId?: string | null;
  refEpoch?: number;
  sharedTab?: BrowserSharedTabState | null;
  pendingHandoff?: BrowserPendingHandoffState | null;
}

/**
 * Normalize a page URL to a sanitized origin (`scheme://host[:port]` without path, query,
 * fragment, or credentials), or `'about:blank'`. Returns `null` for unsupported/invalid URLs.
 */
export function sanitizeSharedOrigin(url: string): string | null {
  const trimmed = url.trim();
  if (trimmed === '') return null;
  if (trimmed.toLowerCase() === 'about:blank') return 'about:blank';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Strip control characters, collapse whitespace, and bound page titles exposed to the Agent.
 */
export function boundSharedTitle(title: string, maxChars = MAX_SHARED_TITLE_CHARS): string {
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : MAX_SHARED_TITLE_CHARS;
  // eslint-disable-next-line no-control-regex
  const cleaned = title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const codePoints = [...cleaned];
  if (codePoints.length <= limit) return cleaned;
  return codePoints.slice(0, limit).join('');
}

export class BrowserSession {
  id: string;
  label = BROWSER_CONTENT_LABEL;
  title = '';
  url: string;
  history: HistoryEntry[];
  historyIndex = 0;
  profilePath: string;
  chatSessionId: string | null;
  displayName: string | null;
  controlMode: ControlMode = 'user';
  loading = true;
  alive = true;
  userTakeoverAt: Date | null = null;
  userTakeoverActive = false;
  takeoverReason: string | null = null;
  takeoverNoticePending = false;
  activeTabId: string;
  refEpoch = 1;
  sharedTab: BrowserSharedTabState | null = null;
  pendingHandoff: BrowserPendingHandoffState | null = null;
  private handoffCounter = 0;
  createdAt: Date;
  updatedAt: Date;

  constructor(
    id: string, url: string, profilePath: string,
    chatSessionId: string | null = null, displayName: string | null = null,
    now: Date = new Date(),
  ) {
    this.id = id;
    this.url = url;
    this.history = [{ url, title: '', visitedAt: now }];
    this.profilePath = profilePath;
    this.chatSessionId = chatSessionId;
    this.displayName = displayName;
    this.activeTabId = id;
    this.createdAt = now;
    this.updatedAt = now;
  }

  /** Rust `#[derive(Clone)]`. */
  clone(): BrowserSession {
    const copy = new BrowserSession(
      this.id, this.url, this.profilePath, this.chatSessionId, this.displayName, new Date(this.createdAt),
    );
    copy.label = this.label;
    copy.title = this.title;
    copy.history = this.history.map(entry => ({
      url: entry.url, title: entry.title, visitedAt: new Date(entry.visitedAt),
    }));
    copy.historyIndex = this.historyIndex;
    copy.controlMode = this.controlMode;
    copy.loading = this.loading;
    copy.alive = this.alive;
    copy.userTakeoverAt = this.userTakeoverAt === null ? null : new Date(this.userTakeoverAt);
    copy.userTakeoverActive = this.userTakeoverActive;
    copy.takeoverReason = this.takeoverReason;
    copy.takeoverNoticePending = this.takeoverNoticePending;
    copy.activeTabId = this.activeTabId;
    copy.refEpoch = this.refEpoch;
    copy.sharedTab = this.sharedTab === null ? null : { ...this.sharedTab };
    copy.pendingHandoff = this.pendingHandoff === null ? null : { ...this.pendingHandoff };
    copy.handoffCounter = this.handoffCounter;
    copy.updatedAt = new Date(this.updatedAt);
    return copy;
  }

  /** Restore navigation/history fields without clobbering ownership, takeover, or tab-share state. */
  restoreNavigationFrom(other: BrowserSession): void {
    const copy = other.clone();
    this.title = copy.title;
    this.url = copy.url;
    this.history = copy.history;
    this.historyIndex = copy.historyIndex;
    this.loading = copy.loading;
    this.refEpoch = copy.refEpoch;
    this.updatedAt = copy.updatedAt;
    if (this.sharedTab === null && copy.sharedTab !== null) {
      const restoredOrigin = sanitizeSharedOrigin(copy.url);
      if (restoredOrigin !== null && restoredOrigin === copy.sharedTab.origin && this.activeTabId === copy.sharedTab.tabId) {
        this.sharedTab = { ...copy.sharedTab };
      }
    } else if (this.sharedTab?.kind === 'user_tab') {
      this.invalidateUserShareOnTabOrOriginChange(this.activeTabId, this.url, this.updatedAt);
    }
  }

  /** In-place replacement matching Rust `*session = other.clone()`. */
  restoreFrom(other: BrowserSession): void {
    const copy = other.clone();
    this.id = copy.id;
    this.label = copy.label;
    this.title = copy.title;
    this.url = copy.url;
    this.history = copy.history;
    this.historyIndex = copy.historyIndex;
    this.profilePath = copy.profilePath;
    this.chatSessionId = copy.chatSessionId;
    this.displayName = copy.displayName;
    this.controlMode = copy.controlMode;
    this.loading = copy.loading;
    this.alive = copy.alive;
    this.userTakeoverAt = copy.userTakeoverAt;
    this.userTakeoverActive = copy.userTakeoverActive;
    this.takeoverReason = copy.takeoverReason;
    this.takeoverNoticePending = copy.takeoverNoticePending;
    this.activeTabId = copy.activeTabId;
    this.refEpoch = copy.refEpoch;
    this.sharedTab = copy.sharedTab;
    this.pendingHandoff = copy.pendingHandoff;
    this.handoffCounter = copy.handoffCounter;
    this.createdAt = copy.createdAt;
    this.updatedAt = copy.updatedAt;
  }

  canGoBack(): boolean {
    return this.historyIndex > 0;
  }
  canGoForward(): boolean {
    return this.historyIndex + 1 < this.history.length;
  }

  bumpRefEpoch(): number {
    this.refEpoch += 1;
    return this.refEpoch;
  }

  snapshot(): BrowserSessionState {
    return {
      id: this.id,
      label: this.label,
      title: this.title,
      url: this.url,
      canGoBack: this.canGoBack(),
      canGoForward: this.canGoForward(),
      loading: this.loading,
      alive: this.alive,
      controlMode: this.controlMode,
      historyIndex: this.historyIndex,
      historyLen: this.history.length,
      chatSessionId: this.chatSessionId,
      profilePath: this.profilePath,
      createdAt: formatTimestamp(this.createdAt),
      updatedAt: formatTimestamp(this.updatedAt),
      userTakeover: this.userTakeoverActive,
      takeoverReason: this.takeoverReason,
      activeTabId: this.activeTabId,
      refEpoch: this.refEpoch,
      sharedTab: this.sharedTab === null ? null : { ...this.sharedTab },
      pendingHandoff: this.pendingHandoff === null ? null : { ...this.pendingHandoff },
    };
  }

  /** Push a new URL, truncating the forward stack. */
  pushUrl(url: string, title: string | null = null, now: Date = new Date()): void {
    const previousOrigin = sanitizeSharedOrigin(this.url);
    const nextOrigin = sanitizeSharedOrigin(url);
    if (this.historyIndex + 1 < this.history.length) {
      this.history.length = this.historyIndex + 1;
    }
    this.history.push({ url, title: title ?? '', visitedAt: now });
    if (this.history.length > MAX_HISTORY) {
      this.history.splice(0, this.history.length - MAX_HISTORY);
    }
    this.historyIndex = Math.max(this.history.length - 1, 0);
    this.url = url;
    this.loading = true;
    this.bumpRefEpoch();
    if (previousOrigin !== nextOrigin) {
      this.invalidateUserShareOnTabOrOriginChange(this.activeTabId, url, now);
    }
    this.updatedAt = now;
  }

  /** Replace the current entry (reuse open / replace navigate). */
  replaceUrl(url: string, title: string | null = null, now: Date = new Date()): void {
    const previousOrigin = sanitizeSharedOrigin(this.url);
    const nextOrigin = sanitizeSharedOrigin(url);
    const entry = this.history[this.historyIndex];
    if (entry !== undefined) {
      entry.url = url;
      if (title !== null) entry.title = title;
      entry.visitedAt = now;
    } else {
      this.history.push({ url, title: title ?? '', visitedAt: now });
      this.historyIndex = 0;
    }
    this.url = url;
    this.loading = true;
    this.bumpRefEpoch();
    if (previousOrigin !== nextOrigin) {
      this.invalidateUserShareOnTabOrOriginChange(this.activeTabId, url, now);
    }
    this.updatedAt = now;
  }

  goBack(now: Date = new Date()): string | null {
    if (!this.canGoBack()) return null;
    const previousOrigin = sanitizeSharedOrigin(this.url);
    this.historyIndex -= 1;
    const entry = this.history[this.historyIndex]!;
    this.url = entry.url;
    this.title = entry.title;
    this.loading = true;
    this.bumpRefEpoch();
    if (previousOrigin !== sanitizeSharedOrigin(entry.url)) {
      this.invalidateUserShareOnTabOrOriginChange(this.activeTabId, entry.url, now);
    }
    this.updatedAt = now;
    return entry.url;
  }

  goForward(now: Date = new Date()): string | null {
    if (!this.canGoForward()) return null;
    const previousOrigin = sanitizeSharedOrigin(this.url);
    this.historyIndex += 1;
    const entry = this.history[this.historyIndex]!;
    this.url = entry.url;
    this.title = entry.title;
    this.loading = true;
    this.bumpRefEpoch();
    if (previousOrigin !== sanitizeSharedOrigin(entry.url)) {
      this.invalidateUserShareOnTabOrOriginChange(this.activeTabId, entry.url, now);
    }
    this.updatedAt = now;
    return entry.url;
  }

  setTitle(title: string, now: Date = new Date()): void {
    this.title = title;
    const entry = this.history[this.historyIndex];
    if (entry !== undefined) entry.title = title;
    if (this.sharedTab !== null && this.sharedTab.tabId === this.activeTabId) {
      this.sharedTab = {
        ...this.sharedTab,
        title: boundSharedTitle(title),
      };
    }
    this.updatedAt = now;
  }

  markLoaded(url: string | null = null, now: Date = new Date()): void {
    const previousOrigin = sanitizeSharedOrigin(this.url);
    if (url !== null) {
      this.url = url;
      const entry = this.history[this.historyIndex];
      if (entry !== undefined) entry.url = url;
      if (previousOrigin !== sanitizeSharedOrigin(url)) {
        this.bumpRefEpoch();
        this.invalidateUserShareOnTabOrOriginChange(this.activeTabId, url, now);
      }
      if (this.pendingHandoff !== null) {
        this.pendingHandoff = {
          ...this.pendingHandoff,
          tabId: this.activeTabId,
          origin: sanitizeSharedOrigin(url),
        };
      }
    }
    this.loading = false;
    this.updatedAt = now;
  }

  markClosed(now: Date = new Date()): void {
    this.alive = false;
    this.loading = false;
    this.sharedTab = null;
    this.pendingHandoff = null;
    this.bumpRefEpoch();
    this.updatedAt = now;
  }

  setShareGrant(
    grant: {
      kind: 'user_tab' | 'agent_session';
      chatSessionId: string;
      tabId: string;
      origin: string;
      title: string;
    },
    now: Date = new Date(),
  ): BrowserSharedTabState {
    if (this.chatSessionId !== null && this.chatSessionId !== grant.chatSessionId) {
      this.bumpRefEpoch();
    }
    const nextEpoch = this.bumpRefEpoch();
    this.activeTabId = grant.tabId;
    const shared: BrowserSharedTabState = {
      kind: grant.kind,
      chatSessionId: grant.chatSessionId,
      browserSessionId: this.id,
      tabId: grant.tabId,
      origin: grant.origin,
      title: boundSharedTitle(grant.title),
      grantedAt: formatTimestamp(now),
      refEpoch: nextEpoch,
    };
    this.sharedTab = shared;
    this.updatedAt = now;
    return { ...shared };
  }

  revokeShareGrant(now: Date = new Date()): boolean {
    if (this.sharedTab === null) return false;
    this.sharedTab = null;
    this.bumpRefEpoch();
    this.updatedAt = now;
    return true;
  }

  /**
   * Synchronize the live active tab/origin from the surface and invalidate a user-shared tab
   * grant immediately if the learner switched tabs or navigated to a new origin outside takeover.
   */
  invalidateUserShareOnTabOrOriginChange(
    liveTabId: string,
    liveUrl: string,
    now: Date = new Date(),
  ): 'none' | 'tab_changed' | 'origin_changed' {
    const previousTabId = this.activeTabId;
    this.activeTabId = liveTabId;
    if (previousTabId !== liveTabId) {
      this.bumpRefEpoch();
    }
    if (this.pendingHandoff !== null) {
      this.pendingHandoff = {
        ...this.pendingHandoff,
        tabId: liveTabId,
        origin: sanitizeSharedOrigin(liveUrl),
      };
    }
    if (this.sharedTab === null) return 'none';
    if (liveTabId !== this.sharedTab.tabId) {
      if (this.sharedTab.kind === 'user_tab' && !this.userTakeoverActive) {
        this.sharedTab = null;
        this.bumpRefEpoch();
        this.updatedAt = now;
        return 'tab_changed';
      }
      return 'none';
    }
    const liveOrigin = sanitizeSharedOrigin(liveUrl);
    if (this.sharedTab.kind === 'user_tab' && !this.userTakeoverActive) {
      if (liveOrigin === null || liveOrigin !== this.sharedTab.origin) {
        this.sharedTab = null;
        this.bumpRefEpoch();
        this.updatedAt = now;
        return 'origin_changed';
      }
    }
    return 'none';
  }

  setControlMode(mode: ControlMode, now: Date = new Date()): void {
    if (mode === 'agent' && this.userTakeoverActive) {
      throw new Error('user_takeover: explicit resume required');
    }
    this.controlMode = mode;
    this.updatedAt = now;
  }

  /**
   * Persistent state-machine user takeover: transitions into `USER_TAKEOVER` until explicit
   * `resumeAgentControl` handback. Elapsed time and page loads never clear this state.
   */
  takeOver(now: Date = new Date(), reason = 'user_takeover'): void {
    this.controlMode = 'user';
    this.userTakeoverAt = now;
    this.userTakeoverActive = true;
    this.takeoverReason = reason;
    this.takeoverNoticePending = true;
    this.bumpRefEpoch();
    const ownerChatId = this.sharedTab?.chatSessionId ?? this.chatSessionId;
    const currentOrigin = sanitizeSharedOrigin(this.url);
    if (this.pendingHandoff === null) {
      this.handoffCounter += 1;
      this.pendingHandoff = {
        handoffId: `${this.id}:handoff:${this.handoffCounter}`,
        browserSessionId: this.id,
        chatSessionId: ownerChatId,
        messageId: null,
        variantId: null,
        blockId: null,
        toolCallId: null,
        tabId: this.activeTabId,
        origin: currentOrigin,
        reason,
        createdAt: formatTimestamp(now),
      };
    } else {
      this.pendingHandoff = {
        ...this.pendingHandoff,
        chatSessionId: this.pendingHandoff.chatSessionId ?? ownerChatId,
        tabId: this.activeTabId,
        origin: currentOrigin,
        reason,
      };
    }
    this.updatedAt = now;
  }

  bindPendingHandoffContext(
    context: {
      chatSessionId: string;
      messageId?: string | null;
      variantId?: string | null;
      blockId?: string | null;
      toolCallId?: string | null;
      tabId?: string | null;
      origin?: string | null;
      reason?: string;
    },
    now: Date = new Date(),
  ): BrowserPendingHandoffState {
    if (!this.userTakeoverActive) {
      this.takeOver(now, context.reason ?? 'user_takeover');
    }
    if (this.pendingHandoff === null) {
      this.handoffCounter += 1;
      this.pendingHandoff = {
        handoffId: `${this.id}:handoff:${this.handoffCounter}`,
        browserSessionId: this.id,
        chatSessionId: context.chatSessionId,
        messageId: context.messageId ?? null,
        variantId: context.variantId ?? null,
        blockId: context.blockId ?? null,
        toolCallId: context.toolCallId ?? null,
        tabId: context.tabId ?? this.activeTabId,
        origin: context.origin ?? sanitizeSharedOrigin(this.url),
        reason: context.reason ?? this.takeoverReason ?? 'user_takeover',
        createdAt: formatTimestamp(now),
      };
    } else {
      // Preserve the first paused tool call identity so model retries cannot clobber it.
      this.pendingHandoff = {
        ...this.pendingHandoff,
        chatSessionId: this.pendingHandoff.chatSessionId ?? context.chatSessionId,
        messageId: this.pendingHandoff.messageId ?? context.messageId ?? null,
        variantId: this.pendingHandoff.variantId ?? context.variantId ?? null,
        blockId: this.pendingHandoff.blockId ?? context.blockId ?? null,
        toolCallId: this.pendingHandoff.toolCallId ?? context.toolCallId ?? null,
        tabId: context.tabId ?? this.pendingHandoff.tabId ?? this.activeTabId,
        origin: context.origin ?? this.pendingHandoff.origin ?? sanitizeSharedOrigin(this.url),
        reason: context.reason ?? this.pendingHandoff.reason,
      };
    }
    this.updatedAt = now;
    return { ...this.pendingHandoff };
  }

  /** Explicit trusted user handback ("我已完成，继续"): releases `USER_TAKEOVER` and restores agent mode. */
  resumeAgentControl(now: Date = new Date()): BrowserPendingHandoffState | null {
    const completed = this.pendingHandoff === null ? null : { ...this.pendingHandoff };
    this.userTakeoverActive = false;
    this.userTakeoverAt = null;
    this.takeoverReason = null;
    this.pendingHandoff = null;
    this.controlMode = 'agent';
    this.bumpRefEpoch();
    this.updatedAt = now;
    return completed;
  }

  /** Explicit user cancellation of pending handback: dismisses the handoff while keeping manual takeover locked. */
  cancelPendingHandoff(now: Date = new Date()): BrowserPendingHandoffState | null {
    const cancelled = this.pendingHandoff === null ? null : { ...this.pendingHandoff };
    this.pendingHandoff = null;
    this.controlMode = 'user';
    this.userTakeoverActive = true;
    if (this.userTakeoverAt === null) {
      this.userTakeoverAt = now;
    }
    if (this.takeoverReason === null) {
      this.takeoverReason = cancelled?.reason ?? 'user_takeover';
    }
    this.takeoverNoticePending = true;
    this.bumpRefEpoch();
    this.updatedAt = now;
    return cancelled;
  }

  /** Clear manual takeover lock when the learner explicitly shares a tab with no pending handoff. */
  clearManualTakeoverIfNoPendingHandoff(now: Date = new Date()): void {
    if (this.pendingHandoff !== null) return;
    this.userTakeoverActive = false;
    this.userTakeoverAt = null;
    this.takeoverReason = null;
    this.updatedAt = now;
  }

  /** ACR 4.0 (A7): consume the "first claim after user takeover" notice latch. */
  consumeTakeoverNotice(): boolean {
    const pending = this.takeoverNoticePending;
    this.takeoverNoticePending = false;
    return pending;
  }

  /**
   * Whether user takeover currently blocks agent operations.
   * Persistent state machine: elapsed time NEVER releases takeover; only explicit
   * `resumeAgentControl` (or explicit new tab share with no pending handoff) clears it.
   */
  isBlockedByUserTakeover(_now: Date = new Date()): boolean {
    return this.userTakeoverActive;
  }
}
