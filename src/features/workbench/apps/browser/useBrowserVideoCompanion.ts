/**
 * useBrowserVideoCompanion — course video state polling, timestamped moment
 * capture, playback rate control, semantic anchor handler registration, and
 * controlled seek retry loop for bidirectional study-note/flashcard jumps.
 */
import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { browserApi, useBrowserSessionStore } from '@/features/browser';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { getErrorMessage } from '@/utils/errorUtils';
import { sourcePage } from './browserSource';
import {
  BROWSER_ANCHOR_NAMESPACE,
  captureCourseVideoNoteMoment,
  deriveVideoLessonKey,
  executeBrowserAnchorReveal,
  isSameVideoLessonUrl,
} from './browserStudyActions';

const VIDEO_SEEK_RETRY_INTERVAL_MS = 250;
const VIDEO_SEEK_RETRY_BUDGET_MS = 5_000;
const MAX_VIDEO_SEEK_ATTEMPTS = 20;

export interface BrowserVideoCompanionOptions {
  sessionId: string | null;
  activeTabId: string | null;
  currentUrl: string;
  title: string;
  loading: boolean;
  gatesDisabled: boolean;
  isVisible: boolean;
  activeWindowRef: React.RefObject<boolean>;
  pageGenerationRef: React.RefObject<number>;
}

export function useBrowserVideoCompanion({
  sessionId,
  activeTabId,
  currentUrl,
  title,
  loading,
  gatesDisabled,
  isVisible,
  activeWindowRef,
  pageGenerationRef,
}: BrowserVideoCompanionOptions) {
  const { t } = useTranslation('workbench');
  const tRef = useRef(t);
  tRef.current = t;

  const setActiveVideo = useBrowserSessionStore((s) => s.setActiveVideo);
  const pendingAnchorReveal = useBrowserSessionStore((s) => s.pendingAnchorReveal);
  const setPendingAnchorReveal = useBrowserSessionStore((s) => s.setPendingAnchorReveal);

  const [capturingVideoMoment, setCapturingVideoMoment] = useState(false);
  const capturingVideoLockRef = useRef(false);
  const courseNoteByLessonRef = useRef<Map<string, string>>(new Map());

  const videoPageKey = `${sessionId ?? ''}\0${activeTabId ?? ''}\0${currentUrl}`;
  const prevVideoPageKeyRef = useRef(videoPageKey);
  useLayoutEffect(() => {
    if (prevVideoPageKeyRef.current !== videoPageKey) {
      prevVideoPageKeyRef.current = videoPageKey;
      setActiveVideo(null);
    }
  }, [setActiveVideo, videoPageKey]);

  // 探测当前页 HTML5 <video> 状态（无视频页最多探测 8 次即静默，有视频页轻量同步当前秒数）
  useEffect(() => {
    if (gatesDisabled || !sessionId || !isVisible) return;
    let cancelled = false;
    let missCount = 0;
    const targetSessionId = sessionId;

    const inspectOnce = async () => {
      if (cancelled || typeof browserApi.videoControl !== 'function') return;
      try {
        const state = await browserApi.videoControl(targetSessionId, { action: 'inspect' });
        if (cancelled) return;
        if (state.hasVideo) {
          missCount = 0;
          setActiveVideo(state);
        } else {
          missCount += 1;
          setActiveVideo(null);
        }
      } catch {
        missCount += 2;
      }
    };

    void inspectOnce();
    const interval = window.setInterval(() => {
      if (missCount >= 8) return;
      void inspectOnce();
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [activeTabId, currentUrl, gatesDisabled, isVisible, loading, sessionId, setActiveVideo]);

  const handleCaptureVideoMoment = useCallback(() => {
    if (gatesDisabled || !sessionId || capturingVideoMoment || capturingVideoLockRef.current) {
      return;
    }
    capturingVideoLockRef.current = true;
    setCapturingVideoMoment(true);
    const lessonKey = deriveVideoLessonKey(currentUrl) || currentUrl;
    const existingNoteId = lessonKey
      ? (courseNoteByLessonRef.current.get(lessonKey) ?? null)
      : null;
    void captureCourseVideoNoteMoment({
      sessionId,
      fallbackUrl: currentUrl,
      fallbackTitle: title,
      existingNoteId,
    })
      .then((res) => {
        if (res.ok && res.noteId && lessonKey) {
          courseNoteByLessonRef.current.set(lessonKey, res.noteId);
        }
        if (res.ok && res.drmProtected && res.timestampLabel) {
          showGlobalNotification(
            'info',
            t('browser.videoCompanion.drmFallbackHint', {
              time: res.timestampLabel,
              defaultValue: '受保护视频流仅记录 {{time}} 时间戳与字幕',
            }),
          );
        }
      })
      .finally(() => {
        capturingVideoLockRef.current = false;
        setCapturingVideoMoment(false);
      });
  }, [capturingVideoMoment, currentUrl, gatesDisabled, sessionId, t, title]);

  const handleSetVideoPlaybackRate = useCallback(
    (rate: number) => {
      if (!sessionId || typeof browserApi.videoControl !== 'function') return;
      const page = pageGenerationRef.current;
      void browserApi
        .videoControl(sessionId, { action: 'set_rate', playbackRate: rate })
        .then((nextState) => {
          if (page === pageGenerationRef.current && nextState.hasVideo) setActiveVideo(nextState);
        })
        .catch((err: unknown) => {
          showGlobalNotification('error', getErrorMessage(err));
        });
    },
    [pageGenerationRef, sessionId, setActiveVideo],
  );

  // 注册 `'browser'` 语义锚点处理器，实现笔记 / FSRS 闪卡双向秒级回跳
  // The kernel aborts in-flight reveals when a handler is unregistered.
  // Keep it mounted across URL, tab and focus updates caused by the reveal.
  useEffect(() => {
    try {
      const kernel = getAppKernel();
      if (!kernel?.anchors) return undefined;
      return kernel.anchors.registerAnchorRevealHandler('custom', {
        canHandle: (anchor) => {
          if (anchor.namespace !== BROWSER_ANCHOR_NAMESPACE) return false;
          return activeWindowRef.current ? 'exact-focused' : 'exact-mounted';
        },
        reveal: (anchor, { signal }) => executeBrowserAnchorReveal(anchor, { signal }),
      });
    } catch {
      return undefined;
    }
  }, [activeWindowRef]);

  const sourceHint = pendingAnchorReveal?.mode === 'webpage' ? pendingAnchorReveal : null;
  const onSourcePage =
    sourceHint !== null && sourcePage(currentUrl) === sourcePage(sourceHint.url);
  useEffect(() => {
    if (sourceHint && !onSourcePage && !loading) setPendingAnchorReveal(null);
  }, [loading, onSourcePage, setPendingAnchorReveal, sourceHint]);

  // 冷启动或新开课页完成加载后，受控探测重试网课秒级 seek（成功后才清锚点，超时无视频如实提示）
  useEffect(() => {
    if (
      !pendingAnchorReveal ||
      pendingAnchorReveal.mode !== 'video' ||
      !sessionId ||
      loading ||
      typeof browserApi.videoControl !== 'function'
    ) {
      return undefined;
    }
    if (Date.now() - pendingAnchorReveal.createdAt > 20_000) {
      setPendingAnchorReveal(null);
      showGlobalNotification(
        'warning',
        tRef.current('browser.videoCompanion.seekVideoNotFound', {
          defaultValue: '当前页面未检测到可定位的视频播放器，已打开原网页',
        }),
      );
      return undefined;
    }
    if (pendingAnchorReveal.timeSec === undefined) {
      setPendingAnchorReveal(null);
      return undefined;
    }
    if (!isSameVideoLessonUrl(currentUrl, pendingAnchorReveal.url)) {
      return undefined;
    }

    const targetTime = pendingAnchorReveal.timeSec;
    const targetSessionId = sessionId;
    const startedAt = Date.now();
    let cancelled = false;
    let inFlight = false;
    let attempts = 0;
    let intervalId: number | null = null;

    const stopLoop = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };

    const failWithNotice = () => {
      if (cancelled) return;
      cancelled = true;
      stopLoop();
      setPendingAnchorReveal(null);
      showGlobalNotification(
        'warning',
        tRef.current('browser.videoCompanion.seekVideoNotFound', {
          defaultValue: '当前页面未检测到可定位的视频播放器，已打开原网页',
        }),
      );
    };

    const attemptSeek = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      attempts += 1;
      try {
        const nextState = await browserApi.videoControl(targetSessionId, {
          action: 'seek',
          timeSec: targetTime,
        });
        if (cancelled) return;
        if (nextState.hasVideo) {
          cancelled = true;
          stopLoop();
          setActiveVideo(nextState);
          setPendingAnchorReveal(null);
          return;
        }
      } catch {
        // SPA 播放器异步初始化期允许继续在超时预算内重试
      } finally {
        inFlight = false;
      }
      if (
        !cancelled &&
        (attempts >= MAX_VIDEO_SEEK_ATTEMPTS ||
          Date.now() - startedAt >= VIDEO_SEEK_RETRY_BUDGET_MS)
      ) {
        failWithNotice();
      }
    };

    void attemptSeek();
    intervalId = window.setInterval(() => {
      void attemptSeek();
    }, VIDEO_SEEK_RETRY_INTERVAL_MS);

    return () => {
      cancelled = true;
      stopLoop();
    };
  }, [
    activeTabId,
    currentUrl,
    loading,
    pendingAnchorReveal,
    sessionId,
    setActiveVideo,
    setPendingAnchorReveal,
  ]);

  return {
    capturingVideoMoment,
    handleCaptureVideoMoment,
    handleSetVideoPlaybackRate,
  };
}
