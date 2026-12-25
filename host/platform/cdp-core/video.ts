/**
 * Unified HTML5 course video geometry, canonical timestamp URL normalization,
 * cross-frame video control, and clean-shot video moment capture.
 */
import {
  buildVideoCleanShotInjectScript,
  buildVideoCleanShotRemoveScript,
  buildVideoProbeScript,
  type CdpVideoControlAction,
} from './scripts.ts';
import { errorMessageOf, type CdpCaptureRegionRect, type CdpSessionTransport } from './transport.ts';

export interface CdpVideoProbePayload {
  hasVideo: boolean;
  score?: number;
  currentTime?: number;
  duration?: number | null;
  paused?: boolean;
  playbackRate?: number;
  muted?: boolean;
  videoWidth?: number;
  videoHeight?: number;
  rect?: CdpCaptureRegionRect;
  contentRect?: CdpCaptureRegionRect;
  activeCaptionText?: string | null;
  pageUrl?: string;
  pageTitle?: string;
}

export interface CdpVideoControlResultData {
  ok: boolean;
  found: boolean;
  hasVideo: boolean;
  action: CdpVideoControlAction;
  currentTime: number;
  duration: number | null;
  paused: boolean;
  playbackRate: number;
  muted: boolean;
  videoWidth: number;
  videoHeight: number;
  rect: CdpCaptureRegionRect | null;
  contentRect: CdpCaptureRegionRect | null;
  activeCaptionText: string;
  pageUrl: string;
  pageTitle: string;
  canonicalTimestampUrl: string;
  reason?: string;
}

/** Remove letterbox / pillarbox black bars from a `<video>` bounding rect using intrinsic dimensions. */
export function computeVideoContentRect(elemRect: CdpCaptureRegionRect, videoWidth: number, videoHeight: number): CdpCaptureRegionRect {
  const base: CdpCaptureRegionRect = {
    x: Math.round(elemRect.x),
    y: Math.round(elemRect.y),
    width: Math.max(1, Math.round(elemRect.width)),
    height: Math.max(1, Math.round(elemRect.height)),
  };
  if (!Number.isFinite(videoWidth) || !Number.isFinite(videoHeight) || videoWidth <= 0 || videoHeight <= 0 || base.width <= 0 || base.height <= 0) {
    return base;
  }
  const elemRatio = base.width / base.height;
  const videoRatio = videoWidth / videoHeight;
  if (Math.abs(elemRatio - videoRatio) <= 0.02) return base;
  if (videoRatio > elemRatio) {
    const contentHeight = Math.max(1, Math.round(base.width / videoRatio));
    return { x: base.x, y: Math.round(base.y + (base.height - contentHeight) / 2), width: base.width, height: contentHeight };
  }
  const contentWidth = Math.max(1, Math.round(base.height * videoRatio));
  return { x: Math.round(base.x + (base.width - contentWidth) / 2), y: base.y, width: contentWidth, height: base.height };
}

/**
 * Unified canonical video timestamp URL builder across desktop Electron CDP and Remote WebSocket CDP.
 * Preserves SPA hash routers (`icourse163.org`, `/courses/`), uses `?t=<s>s` for YouTube,
 * `?t=<s>` for Bilibili, and `#t=<s>` for direct HTML5 media and Coursera lectures.
 */
export function buildCanonicalVideoTimestampUrl(rawUrl: string, timeSec: number): string {
  const sec = Math.max(0, Math.floor(Number.isFinite(timeSec) ? timeSec : 0));
  if (!rawUrl || rawUrl.trim() === '' || rawUrl === 'about:blank' || sec <= 0) return rawUrl;
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return rawUrl; }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (host.includes('icourse163.org') || path.includes('/courses/')) return parsed.toString();
  if (host.includes('youtube.com') || host === 'youtu.be') { parsed.searchParams.set('t', `${sec}s`); return parsed.toString(); }
  if (host.includes('bilibili.com')) { parsed.searchParams.set('t', String(sec)); return parsed.toString(); }
  if (/\.(?:mp4|webm|ogg|mov)(?:$)/i.test(path)) { parsed.hash = `t=${sec}`; return parsed.toString(); }
  if (host.includes('coursera.org') && (parsed.hash === '' || /^#t=\d+/i.test(parsed.hash))) { parsed.hash = `t=${sec}`; return parsed.toString(); }
  return parsed.toString();
}

export async function probeVideoInSession(
  transport: CdpSessionTransport,
  options: { action?: CdpVideoControlAction; timeSec?: number; playbackRate?: number; maxPlaybackRate?: number; minPlaybackRate?: number; sessionId?: string },
): Promise<CdpVideoProbePayload | null> {
  const val = await transport.evaluate<unknown>(buildVideoProbeScript(options), { sessionId: options.sessionId, awaitPromise: true });
  return val !== null && typeof val === 'object' && !Array.isArray(val) ? (val as CdpVideoProbePayload) : null;
}

export async function controlHtml5Video(
  transport: CdpSessionTransport,
  options: {
    action?: CdpVideoControlAction;
    timeSec?: number;
    playbackRate?: number;
    minPlaybackRate?: number;
    maxPlaybackRate?: number;
    mainSessionId?: string;
    childIframeSessions?: ReadonlyArray<{ sessionId: string; frameId?: string }>;
    resolveFrameOffset?: (frameId: string) => Promise<{ offsetX: number; offsetY: number }>;
    fallbackUrl: string;
    fallbackTitle: string;
    preferFallbackUrl?: boolean;
    noVideoReason?: string;
  },
): Promise<CdpVideoControlResultData> {
  const action = options.action ?? 'inspect';
  let bestSessionId: string | undefined;
  let bestFrameId: string | undefined;
  let bestProbe = await probeVideoInSession(transport, {
    action, timeSec: options.timeSec, playbackRate: options.playbackRate,
    minPlaybackRate: options.minPlaybackRate, maxPlaybackRate: options.maxPlaybackRate, sessionId: options.mainSessionId,
  });
  const topPageUrl = options.preferFallbackUrl ? (options.fallbackUrl || bestProbe?.pageUrl || '') : (bestProbe?.pageUrl || options.fallbackUrl);
  const topPageTitle = options.preferFallbackUrl ? (options.fallbackTitle || bestProbe?.pageTitle || '') : (bestProbe?.pageTitle || options.fallbackTitle);

  if (!bestProbe?.hasVideo && options.childIframeSessions) {
    for (const child of options.childIframeSessions) {
      try {
        const childProbe = await probeVideoInSession(transport, {
          action, timeSec: options.timeSec, playbackRate: options.playbackRate,
          minPlaybackRate: options.minPlaybackRate, maxPlaybackRate: options.maxPlaybackRate, sessionId: child.sessionId,
        });
        if (childProbe?.hasVideo && (childProbe.score ?? 0) > (bestProbe?.score ?? -1)) {
          bestProbe = childProbe;
          bestSessionId = child.sessionId;
          bestFrameId = child.frameId;
        }
      } catch (error) {
        transport.log?.('debug', `[cdp-core] videoControl iframe probe skipped (${child.sessionId}): ${errorMessageOf(error)}`);
      }
    }
  }

  if (!bestProbe?.hasVideo || !bestProbe.rect) {
    return {
      ok: false, found: false, hasVideo: false, action, currentTime: 0, duration: null, paused: true,
      playbackRate: 1, muted: false, videoWidth: 0, videoHeight: 0, rect: null, contentRect: null,
      activeCaptionText: '', pageUrl: topPageUrl, pageTitle: topPageTitle, canonicalTimestampUrl: topPageUrl,
      reason: options.noVideoReason ?? 'no_video_element',
    };
  }

  let rect: CdpCaptureRegionRect = { ...bestProbe.rect };
  if (bestSessionId !== undefined && bestFrameId !== undefined && options.resolveFrameOffset) {
    const { offsetX, offsetY } = await options.resolveFrameOffset(bestFrameId);
    rect = { x: rect.x + offsetX, y: rect.y + offsetY, width: rect.width, height: rect.height };
  }
  const videoWidth = bestProbe.videoWidth ?? 0;
  const videoHeight = bestProbe.videoHeight ?? 0;
  const contentRect = bestProbe.contentRect
    ? { x: bestProbe.contentRect.x + (rect.x - bestProbe.rect.x), y: bestProbe.contentRect.y + (rect.y - bestProbe.rect.y), width: bestProbe.contentRect.width, height: bestProbe.contentRect.height }
    : computeVideoContentRect(rect, videoWidth, videoHeight);
  const currentTime = bestProbe.currentTime ?? 0;

  return {
    ok: true, found: true, hasVideo: true, action, currentTime, duration: bestProbe.duration ?? null,
    paused: bestProbe.paused ?? true, playbackRate: bestProbe.playbackRate ?? 1, muted: bestProbe.muted ?? false,
    videoWidth, videoHeight, rect, contentRect,
    activeCaptionText: typeof bestProbe.activeCaptionText === 'string' ? bestProbe.activeCaptionText : '',
    pageUrl: topPageUrl, pageTitle: topPageTitle, canonicalTimestampUrl: buildCanonicalVideoTimestampUrl(topPageUrl, currentTime),
  };
}

export interface VideoMomentScreenshot {
  available: boolean;
  mimeType?: 'image/png' | 'image/jpeg';
  dataBase64?: string;
  width?: number;
  height?: number;
  reasonCode?: string;
  reason?: string;
}

export interface CdpCaptureVideoMomentResult<TCaption extends string | null = string> {
  ok: boolean;
  hasVideo: boolean;
  imageDataUrl: string;
  dataBase64?: string;
  mimeType?: 'image/png' | 'image/jpeg';
  width?: number;
  height?: number;
  currentTime: number;
  duration: number | null;
  paused?: boolean;
  playbackRate?: number;
  pageUrl: string;
  pageTitle: string;
  canonicalTimestampUrl?: string;
  activeCaptionText: TCaption;
  reason?: string;
  error?: string;
}

/**
 * Shared clean-shot HTML5 video capture workflow:
 * inspect active video -> hide player chrome (via custom host hook or injected style) ->
 * capture cropped `contentRect` -> restore chrome in `finally`.
 */
export async function captureHtml5VideoMoment<TCaption extends string | null = string>(
  transport: CdpSessionTransport,
  options: {
    inspect: () => Promise<CdpVideoControlResultData>;
    captureClip: (rect: CdpCaptureRegionRect) => Promise<VideoMomentScreenshot>;
    hideOverlayChrome?: boolean;
    styleTargetSessions: ReadonlyArray<string | undefined>;
    acquireMainChromeHide?: () => Promise<() => Promise<void> | void>;
    emptyCaption: TCaption;
    preferReasonCodeOnShotFail?: boolean;
  },
): Promise<CdpCaptureVideoMomentResult<TCaption>> {
  const inspected = await options.inspect();
  const captionVal = (inspected.activeCaptionText !== '' ? inspected.activeCaptionText : options.emptyCaption) as TCaption;
  if (!inspected.found || !inspected.contentRect) {
    return {
      ok: false, hasVideo: false, imageDataUrl: '', currentTime: 0, duration: null,
      pageUrl: inspected.pageUrl, pageTitle: inspected.pageTitle, canonicalTimestampUrl: inspected.canonicalTimestampUrl,
      activeCaptionText: options.emptyCaption,
      reason: inspected.reason ?? 'no_video_element',
      error: inspected.reason === 'no_video_element' ? 'No active HTML5 video element found on the current page.' : (inspected.reason ?? 'No active HTML5 video element found on the current page.'),
    };
  }

  const hideChrome = options.hideOverlayChrome !== false;
  const injectExpr = buildVideoCleanShotInjectScript();
  const removeExpr = buildVideoCleanShotRemoveScript();
  let releaseMainHide: (() => Promise<void> | void) | null = null;

  try {
    if (hideChrome) {
      if (options.acquireMainChromeHide) {
        releaseMainHide = await options.acquireMainChromeHide();
      }
      for (const sid of options.styleTargetSessions) {
        try { await transport.evaluate<boolean>(injectExpr, { sessionId: sid }); }
        catch (error) { transport.log?.('debug', `[cdp-core] hide video overlay style skipped: ${errorMessageOf(error)}`); }
      }
      await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 60); });
    }

    const shot = await options.captureClip(inspected.contentRect);
    if (!shot.available || !shot.dataBase64 || !shot.mimeType) {
      return {
        ok: false, hasVideo: true, imageDataUrl: '', currentTime: inspected.currentTime, duration: inspected.duration,
        pageUrl: inspected.pageUrl, pageTitle: inspected.pageTitle, canonicalTimestampUrl: inspected.canonicalTimestampUrl,
        activeCaptionText: captionVal,
        reason: options.preferReasonCodeOnShotFail ? (shot.reasonCode ?? shot.reason ?? 'PLATFORM_API_UNAVAILABLE') : (shot.reason ?? 'PLATFORM_API_UNAVAILABLE'),
        error: shot.reason ?? 'screenshot unavailable',
      };
    }

    return {
      ok: true, hasVideo: true,
      imageDataUrl: `data:${shot.mimeType};base64,${shot.dataBase64}`,
      dataBase64: shot.dataBase64, mimeType: shot.mimeType, width: shot.width ?? 0, height: shot.height ?? 0,
      currentTime: inspected.currentTime, duration: inspected.duration, paused: inspected.paused, playbackRate: inspected.playbackRate,
      pageUrl: inspected.pageUrl, pageTitle: inspected.pageTitle,
      ...(inspected.canonicalTimestampUrl ? { canonicalTimestampUrl: inspected.canonicalTimestampUrl } : {}),
      activeCaptionText: captionVal,
    };
  } finally {
    if (hideChrome) {
      if (releaseMainHide) {
        try { await releaseMainHide(); }
        catch (error) { transport.log?.('debug', `[cdp-core] release main video chrome hide skipped: ${errorMessageOf(error)}`); }
      }
      for (const sid of options.styleTargetSessions) {
        try { await transport.evaluate<boolean>(removeExpr, { sessionId: sid }); }
        catch (error) { transport.log?.('debug', `[cdp-core] restore video overlay style skipped: ${errorMessageOf(error)}`); }
      }
    }
  }
}
