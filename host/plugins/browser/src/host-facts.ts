/**
 * Host-verified browser session facts tracker (v2).
 * Records trusted host-side observations (visited origins/URLs, blocked navigations,
 * latest screenshot metadata, user takeovers, succeeded/failed action counts) independently
 * of untrusted page/model claims, with strict serialization budgets for KV-cache stability.
 *
 * 100% Web-API portable (no Node builtins or globals).
 */

export const MAX_BLOCKED_NAVIGATIONS = 50;
export const MAX_VISITED_URLS = 12;
export const MAX_VISITED_URL_CHARS = 160;
export const MAX_HOST_FACTS_SERIALIZED_CHARS = 1_200;

export type BrowserFactsMode = 'interactive' | 'headless' | 'remote';

export interface BrowserBlockedNavigationFact {
  url: string;
  reason: string;
  at: string;
}

export interface BrowserLatestScreenshotFact {
  path: string | null;
  locator: string | null;
  width: number;
  height: number;
  capturedAt: string;
}

export interface BrowserHostFacts {
  sessionId: string;
  mode: BrowserFactsMode;
  visitedOrigins: string[];
  visitedUrls?: string[];
  blockedNavigations: Array<{ url: string; reason: string; at: string }>;
  latestScreenshot: {
    path: string | null;
    locator: string | null;
    width: number;
    height: number;
    capturedAt: string;
  } | null;
  downloadsCount: number;
  userTakeoverCount: number;
  /** Backward-compatible alias for `succeededActions`. */
  actionCount: number;
  succeededActions?: number;
  failedActions?: number;
  finalUrl: string | null;
}

function extractOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.origin || parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    // boundary-allow empty-catch: malformed URLs simply do not contribute an origin
    return null;
  }
}

export function sanitizeVisitedUrl(url: string, maxChars = MAX_VISITED_URL_CHARS): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.origin || parsed.origin === 'null') return null;
    const stripped = `${parsed.origin}${parsed.pathname}`;
    if (stripped.length <= maxChars) return stripped;
    return `${stripped.slice(0, Math.max(0, maxChars - 1))}…`;
  } catch {
    // boundary-allow empty-catch: malformed URLs are excluded from visitedUrls
    return null;
  }
}

function truncateString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return maxChars <= 1 ? value.slice(0, maxChars) : `${value.slice(0, maxChars - 1)}…`;
}

/**
 * Compact a `BrowserHostFacts` payload so `JSON.stringify(result).length <= maxChars`,
 * trimming oldest entries first while preserving core session metadata and action counters.
 */
export function compactBrowserHostFacts(
  facts: BrowserHostFacts,
  maxChars = MAX_HOST_FACTS_SERIALIZED_CHARS,
): BrowserHostFacts {
  const out: BrowserHostFacts = {
    sessionId: facts.sessionId,
    mode: facts.mode,
    visitedOrigins: [...facts.visitedOrigins].slice(-MAX_VISITED_URLS),
    visitedUrls: facts.visitedUrls ? [...facts.visitedUrls].slice(-MAX_VISITED_URLS) : [],
    blockedNavigations: facts.blockedNavigations.map(entry => ({ ...entry })),
    latestScreenshot: facts.latestScreenshot === null ? null : { ...facts.latestScreenshot },
    downloadsCount: facts.downloadsCount,
    userTakeoverCount: facts.userTakeoverCount,
    actionCount: facts.actionCount,
    succeededActions: facts.succeededActions ?? facts.actionCount,
    failedActions: facts.failedActions ?? 0,
    finalUrl: facts.finalUrl === null ? null : (sanitizeVisitedUrl(facts.finalUrl) ?? truncateString(facts.finalUrl, MAX_VISITED_URL_CHARS)),
  };

  const size = () => JSON.stringify(out).length;
  if (size() <= maxChars) return out;

  // Step 1: normalize blocked navigation strings and drop oldest entries
  out.blockedNavigations = out.blockedNavigations.map(entry => ({
    url: sanitizeVisitedUrl(entry.url, 80) ?? truncateString(entry.url, 80),
    reason: truncateString(entry.reason, 48),
    at: entry.at,
  }));
  while (out.blockedNavigations.length > 0 && size() > maxChars) {
    out.blockedNavigations.shift();
  }
  if (size() <= maxChars) return out;

  // Step 2: trim visitedUrls from oldest
  while (out.visitedUrls !== undefined && out.visitedUrls.length > 0 && size() > maxChars) {
    out.visitedUrls.shift();
  }
  if (size() <= maxChars) return out;

  // Step 3: trim visitedOrigins from oldest
  while (out.visitedOrigins.length > 0 && size() > maxChars) {
    out.visitedOrigins.shift();
  }
  if (size() <= maxChars) return out;

  // Step 4: compact screenshot path/locator and finalUrl if still over budget
  if (out.latestScreenshot !== null && size() > maxChars) {
    out.latestScreenshot = {
      ...out.latestScreenshot,
      path: out.latestScreenshot.path === null ? null : truncateString(out.latestScreenshot.path, 80),
      locator: out.latestScreenshot.locator === null ? null : truncateString(out.latestScreenshot.locator, 80),
    };
  }
  if (out.finalUrl !== null && size() > maxChars) {
    out.finalUrl = truncateString(out.finalUrl, 80);
  }
  if (out.latestScreenshot !== null && size() > maxChars) {
    out.latestScreenshot = null;
  }
  if (out.finalUrl !== null && size() > maxChars) {
    out.finalUrl = null;
  }
  return out;
}

export function serializeBrowserHostFacts(
  facts: BrowserHostFacts,
  maxChars = MAX_HOST_FACTS_SERIALIZED_CHARS,
): string {
  return JSON.stringify(compactBrowserHostFacts(facts, maxChars));
}

export class BrowserHostFactsTracker {
  private readonly now: () => Date;
  private readonly visitedOrigins: string[] = [];
  private readonly visitedUrls: string[] = [];
  private readonly blockedNavigations: BrowserBlockedNavigationFact[] = [];
  private latestScreenshot: BrowserLatestScreenshotFact | null = null;
  private userTakeoverCount = 0;
  private succeededActions = 0;
  private failedActions = 0;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  recordNavigation(url: string): void {
    const origin = extractOrigin(url);
    if (origin !== null) {
      const existingOriginIdx = this.visitedOrigins.indexOf(origin);
      if (existingOriginIdx === -1) {
        if (this.visitedOrigins.length >= MAX_VISITED_URLS) {
          this.visitedOrigins.shift();
        }
        this.visitedOrigins.push(origin);
      }
    }
    const sanitizedUrl = sanitizeVisitedUrl(url, MAX_VISITED_URL_CHARS);
    if (sanitizedUrl !== null) {
      const existingUrlIdx = this.visitedUrls.indexOf(sanitizedUrl);
      if (existingUrlIdx !== -1) {
        this.visitedUrls.splice(existingUrlIdx, 1);
      } else if (this.visitedUrls.length >= MAX_VISITED_URLS) {
        this.visitedUrls.shift();
      }
      this.visitedUrls.push(sanitizedUrl);
    }
  }

  recordBlocked(url: string, reason: string, at?: string): void {
    if (this.blockedNavigations.length >= MAX_BLOCKED_NAVIGATIONS) {
      this.blockedNavigations.shift();
    }
    this.blockedNavigations.push({
      url,
      reason,
      at: at ?? this.now().toISOString(),
    });
  }

  recordScreenshot(info: BrowserLatestScreenshotFact): void {
    this.latestScreenshot = {
      path: info.path,
      locator: info.locator,
      width: info.width,
      height: info.height,
      capturedAt: info.capturedAt,
    };
  }

  recordTakeover(): void {
    this.userTakeoverCount += 1;
  }

  /** Record a completed browser action. Defaults to `succeeded = true` for backward compatibility. */
  recordAction(succeeded = true): void {
    if (succeeded) {
      this.succeededActions += 1;
    } else {
      this.failedActions += 1;
    }
  }

  recordSucceededAction(): void {
    this.succeededActions += 1;
  }

  recordFailedAction(): void {
    this.failedActions += 1;
  }

  reset(): void {
    this.visitedOrigins.length = 0;
    this.visitedUrls.length = 0;
    this.blockedNavigations.length = 0;
    this.latestScreenshot = null;
    this.userTakeoverCount = 0;
    this.succeededActions = 0;
    this.failedActions = 0;
  }

  snapshot(
    sessionId: string,
    mode: BrowserFactsMode,
    downloadsCount: number,
    finalUrl: string | null,
  ): BrowserHostFacts {
    const raw: BrowserHostFacts = {
      sessionId,
      mode,
      visitedOrigins: [...this.visitedOrigins],
      visitedUrls: [...this.visitedUrls],
      blockedNavigations: this.blockedNavigations.map(entry => ({ ...entry })),
      latestScreenshot: this.latestScreenshot === null ? null : { ...this.latestScreenshot },
      downloadsCount,
      userTakeoverCount: this.userTakeoverCount,
      actionCount: this.succeededActions,
      succeededActions: this.succeededActions,
      failedActions: this.failedActions,
      finalUrl,
    };
    return compactBrowserHostFacts(raw, MAX_HOST_FACTS_SERIALIZED_CHARS);
  }
}
