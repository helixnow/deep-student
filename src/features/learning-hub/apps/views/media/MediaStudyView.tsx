/**
 * MediaStudyView — 音视频预览 + 转写 / 字幕 / 时间戳跳转 / 断点续播 / 帧引用
 *
 * 契约：docs/dev/media-learning/README.md §1.3 / §2。不新增页面：挂在
 * FileContentView 的音视频分支里，学习资源页标签、聊天右侧面板、工作台 file
 * 窗共用。
 *
 * 宽容器将字幕置于播放器右侧，低矮的音频预览在两栏都够宽时平分空间。
 * 其余窄面板将字幕置于播放器下方。
 *
 * 音视频子应用（学习页）经 MediaStudyCompanionContext 注入讲义 / 问答 / 练习分区：
 * 字幕面板变为「字幕 / 讲义 / 问答 / 练习」分段面板（始终可见），讲义入口移入讲义分区；
 * 资源库与聊天右侧面板无 context，工具栏多一个「在音视频中学习」跳转。
 *
 * B 站链接条目（`bilibili` 非空）：默认在应用自己的播放器里播放 `bilistream://`（后端取 B 站
 * MP4 地址并转发 Range 请求），截帧 / 字幕轨 / 播放进度与本地视频一样可用；直接播放出错时
 * 退回 B 站外链播放器（iframe，不能截帧、不记进度）。没有本地音频文件，所以不能转写，
 * 字幕从 B 站重新获取。应用内播放可切换清晰度（后端按登录身份取可用档位，控制条上的菜单），
 * 切换时保持播放位置与播放 / 暂停；外链播放器拿不到应用里的登录，始终按游客播放。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  Camera,
  ClosedCaptioning,
  DotsThree,
  FileArrowDown,
  FileArrowUp,
  FileText,
  MagnifyingGlass,
  Subtitles,
  Waveform,
  X,
  CircleNotch,
  ArrowClockwise,
  ArrowSquareOut,
  ArrowUpRight,
  Television,
  Target,
  TreeStructure,
  Headphones,
  FloppyDisk,
  FolderOpen,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { base64ToBlob, dstu, type DstuNode } from '@/dstu';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useReserveNotificationTop } from '@/hooks/useNotificationPlacement';
import { useMobileSubviewChrome } from '@/components/layout/MobileSubviewChromeContext';
import { SaveAsNoteFolderPicker, useSaveAsNoteFlow } from '@/shared/notes';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { formatTranscriptForWebExport } from './transcriptExport';
import { isWebUiShell } from '@/utils/platform';
import { normalizeWebUiMediaStreamUrl as normalizeWebUiMediaUrl } from './mediaStreamSource';
import { isTauriEnvironment, openUrl } from '@/utils/urlOpener';
import {
  isSupportedSubtitleFileName,
  normalizeSubtitleFileForImport,
  UNSUPPORTED_SUBTITLE_FORMAT_ERROR,
} from './subtitleUploadParser';
import { DsButton } from '@/components/ui/DsButton';
import {
  PreviewEmbeddedToolbarActionsSlot,
  usePreviewToolbarSlots,
} from '@/components/shared/PreviewToolbarSlotContext';
import {
  DsAlertDialog,
  DsDialog,
  DsDialogBody,
  DsDialogHeader,
  DsDialogTitle,
} from '@/components/ui/DsDialog';
import { Input } from '@/components/ui/shad/Input';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import {
  AppMenu,
  AppMenuTrigger,
  AppMenuContent,
  AppMenuItem,
  AppMenuSeparator,
} from '@/components/ui/app-menu';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { fileManager, saveAndroidStagedFile, usesAndroidSaf } from '@/utils/fileManager';
import { abortStagedUpload, stageBlobUpload } from '@/utils/stagedUpload';
import { useReferenceToChat } from '@/features/learning-hub/useReferenceToChat';
import { uploadAttachmentBlob } from '@/features/chat/context/vfsRefApi';
import { AudioPlayer } from './AudioPlayer';
import { VideoPlayer } from './VideoPlayer';
import { BilibiliEmbedPlayer } from './BilibiliEmbedPlayer';
import { BilibiliLinkDialog, type BilibiliLinkDialogMode } from './BilibiliLinkDialog';
import { buildBilibiliPageUrl, type BilibiliLinkDescriptor } from './bilibiliLinkApi';
import { shortQualityLabel } from './bilibiliAccount';
import { useBilibiliQuality } from './useBilibiliQuality';
import type { MediaPlaybackError } from './useMediaPlayback';
import type { MediaPlayerHandle, MediaPlayerStatus } from './mediaPlayerHandle';
import type { TranscriptExportFormat, TranscriptSegment } from './mediaTranscriptApi';
import { useMediaTranscript } from './useMediaTranscript';
import { useTranscriptTrack } from './useTranscriptTrack';
import { useMediaProgressSync } from './useMediaProgressSync';
import { matchesMediaFocusTarget, useMediaFocusListener } from './useMediaFocusListener';
import {
  PENDING_MEDIA_FOCUS_TTL_MS,
  rememberPendingMediaFocus,
  requestMediaFocusUntilHandled,
  takePendingMediaFocus,
} from './mediaRefEvents';
import { TranscriptPanel, selectDisplaySegments } from './TranscriptPanel';
import { findActiveSegmentIndex } from './transcriptVtt';
import { HandoutGenerateButton } from '@/features/media-handout';
import { sendSelectionToChatInput } from '@/features/pdf/selectionStudyActions';
import { formatMediaRefTimestamp } from './mediaRefTime';
import { captureVideoFrame, CaptureFrameError, frameFileName } from './captureVideoFrame';
import {
  buildTranscriptQuote,
  FRAME_CONTEXT_RADIUS_SECONDS,
  formatTranscriptLines,
  segmentsInWindow,
} from './transcriptExcerpt';
import { makeMediaCards } from './mediaCards';
import {
  checkpointState,
  findCrossedCheckpoint,
  useMediaCheckpoints,
  type MediaCheckpoint,
} from './mediaCheckpoints';
import { CHECKPOINT_REWATCH_LEAD_SECONDS, MediaCheckpointCard } from './MediaCheckpointCard';
import { chapterIndexAt, useMediaChapters } from './mediaChapters';
import type { MediaScrubberMarker, MediaScrubberRange } from './MediaScrubber';
import {
  MEDIA_STUDY_TRANSCRIPT_TAB,
  useMediaStudyCompanion,
  type MediaStudyCompanionRenderContext,
} from './mediaStudyCompanion';
import {
  MEDIA_STUDIO_FOCUS_SCOPE,
  openMediaStudio,
  useMediaStudioNavStore,
} from '@/features/media-studio/mediaStudioNavigation';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import type { AnchorEdgeRecord } from '@/ui-kernel/contracts/interop';
import {
  groupMediaAnchorEdgesByCue,
  useMediaAnchorReveal,
} from './mediaInteropBridge';
import { resolveCueBranchTintMap, useMediaTintDarkTheme } from './mediaKeyframeExcerpt';

/** 常规高度下字幕面板放到右侧所需的最小容器宽度 */
export const SIDE_LAYOUT_MIN_WIDTH = 900;

/** 「到点暂停作答」偏好（默认只标记不打断） */
const PAUSE_AT_CHECKPOINTS_KEY = 'media-study.pauseAtCheckpoints';
/** 「后台听课」偏好（切视图时允许视频继续后台播放音频） */
const BACKGROUND_PLAYBACK_KEY = 'media-study.backgroundPlayback';
/** 答错的检查点在进度条上标出的回看区间：锚点前 15 秒到后 30 秒 */
const WEAK_RANGE_AFTER_SECONDS = 30;

function readBackgroundPlayback(): boolean {
  try {
    return window.localStorage.getItem(BACKGROUND_PLAYBACK_KEY) === '1';
  } catch {
    return false;
  }
}

function writeBackgroundPlayback(value: boolean): void {
  try {
    window.localStorage.setItem(BACKGROUND_PLAYBACK_KEY, value ? '1' : '0');
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

function readPauseAtCheckpoints(): boolean {
  try {
    return window.localStorage.getItem(PAUSE_AT_CHECKPOINTS_KEY) === '1';
  } catch {
    return false;
  }
}

function writePauseAtCheckpoints(value: boolean): void {
  try {
    window.localStorage.setItem(PAUSE_AT_CHECKPOINTS_KEY, value ? '1' : '0');
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

const toolbarButtonClass =
  'h-8 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!min-w-11';
const LIBRARY_SUBTITLE_EXT_RE = /\.(srt|vtt|ass|ssa)$/i;

function isLibrarySubtitleNode(node: DstuNode): boolean {
  return node.type === 'file' && LIBRARY_SUBTITLE_EXT_RE.test(node.name.trim());
}

// 覆盖确认仅适用于当时看到的字幕。相同内容的刷新无需重复确认。
function matchesConfirmedSubtitles(current: readonly TranscriptSegment[], confirmed?: readonly TranscriptSegment[]): boolean {
  if (current === confirmed) return true;
  if (!confirmed || current.length !== confirmed.length) return false;
  return current.every((line, index) => {
    const previous = confirmed[index];
    return previous.idx === line.idx && previous.status === line.status && previous.text === line.text
      && previous.startMs === line.startMs && previous.endMs === line.endMs;
  });
}

function resolveSubtitleMimeType(fileName: string): string {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith('.vtt')) return 'text/vtt;charset=utf-8';
  return 'text/plain;charset=utf-8';
}


export interface MediaStudyViewProps {
  kind: 'audio' | 'video';
  src: string;
  /** FileContentView 传入的媒体源类型（用于播放守卫抑制中间态误报） */
  sourceKind?: 'stream' | 'blob';
  sourceSizeBytes?: number;
  /** VFS File 资源 ID（file_*），转写 / 进度命令的 resource_id */
  resourceId: string;
  sourceId?: string;
  nodePath?: string;
  fileName: string;
  meta?: string;
  compatibilityHint?: string;
  isActive?: boolean;
  focusScopeId?: string;
  onError: (reason?: MediaPlaybackError) => void;
  /** B 站链接条目的描述；非空时用内嵌播放器 */
  bilibili?: BilibiliLinkDescriptor | null;
}

function useMediaLayout(ref: React.RefObject<HTMLElement | null>, preview: MediaStudyViewProps['kind'] | null) {
  const [layout, setLayout] = useState<'side' | 'bottom' | 'split-audio' | 'split-video' | 'short'>('bottom');
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = (width: number, height: number) => {
      const short = height > 0 && height <= 540;
      if (width >= SIDE_LAYOUT_MIN_WIDTH) setLayout('side');
      else if (preview === 'audio' && short) {
        // Reserve at least 360px per column for the transport and transcript actions.
        setLayout(width >= 720 ? 'split-audio' : 'short');
      } else if (preview === 'video' && short) {
        // The full controls need 544px when both timecodes include hours, plus 300px for the transcript.
        setLayout(width >= 544 + 300 ? 'split-video' : 'short');
      } else setLayout('bottom');
    };
    measure(el.clientWidth, el.clientHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) measure(rect.width, rect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, preview]);
  return layout;
}

export const MediaStudyView: React.FC<MediaStudyViewProps> = ({
  kind,
  src,
  sourceKind,
  sourceSizeBytes,
  resourceId,
  sourceId,
  nodePath,
  fileName,
  meta,
  compatibilityHint,
  isActive = true,
  focusScopeId,
  onError,
  bilibili = null,
}) => {
  const { t } = useTranslation(['learningHub', 'common', 'mediaStudio', 'workbench']);
  const isMobileViewport = useIsMobile();
  const hasPreviewToolbarSlots = Boolean(usePreviewToolbarSlots());
  const tintDark = useMediaTintDarkTheme();
  const rootRef = useRef<HTMLDivElement | null>(null);
  useReserveNotificationTop(rootRef, isActive && sourceKind != null);
  const [shellMenuState, setShellMenuState] = useState<{
    saveCollapsed: boolean;
    canSave: boolean;
    hasOpenExternal: boolean;
    canOpenExternal: boolean;
    hasReveal: boolean;
    canReveal: boolean;
  } | null>(null);
  const syncShellMenuState = useCallback(() => {
    const shellRoot = rootRef.current?.closest<HTMLElement>('[data-file-preview-root]');
    if (!shellRoot) {
      setShellMenuState(null);
      return;
    }
    setShellMenuState({
      saveCollapsed: shellRoot.dataset.shellSaveCollapsed === 'true',
      canSave: shellRoot.dataset.shellCanSave === 'true',
      hasOpenExternal: shellRoot.dataset.shellHasOpenExternal === 'true',
      canOpenExternal: shellRoot.dataset.shellCanOpenExternal === 'true',
      hasReveal: shellRoot.dataset.shellHasReveal === 'true',
      canReveal: shellRoot.dataset.shellCanReveal === 'true',
    });
  }, []);
  const dispatchShellAction = useCallback((action: 'save' | 'open' | 'reveal') => {
    const shellRoot = rootRef.current?.closest<HTMLElement>('[data-file-preview-root]');
    shellRoot?.dispatchEvent(new CustomEvent('file-preview-shell-action', { detail: { action } }));
  }, []);
  const handleRef = useRef<MediaPlayerHandle | null>(null);
  const isVideo = kind === 'video';
  const companion = useMediaStudyCompanion();
  const isLink = bilibili !== null;
  const layout = useMediaLayout(rootRef, companion || isLink ? null : kind);
  const sideLayout = layout !== 'bottom' && layout !== 'short';
  const androidEmbed = usesAndroidSaf();
  /** 链接条目直接播放出错后退回 B 站外链播放器（换条目时重置） */
  const [linkEmbed, setLinkEmbed] = useState(androidEmbed);
  /** 外链播放器是播放出错自动退回的（提示语不同） */
  const [embedFallback, setEmbedFallback] = useState(false);
  const [linkFailure, setLinkFailure] = useState<string | null>(null);
  useEffect(() => {
    setLinkEmbed(androidEmbed);
    setEmbedFallback(false);
    setLinkFailure(null);
  }, [resourceId, androidEmbed]);
  /** 外链 iframe 播放：拿不到画面与进度 */
  const embedPlayback = isLink && linkEmbed;
  const bilibiliQuality = useBilibiliQuality(isLink && !androidEmbed ? resourceId : null);
  const playerSrc = normalizeWebUiMediaUrl(isLink ? (bilibiliQuality.streamUrl ?? src) : src);
  /** 讲义 / 伴随分区按此取帧：外链播放器没有可抽帧的画面 */
  const contentKind = embedPlayback ? 'audio' : kind;

  // ---------------------------------------------------------------- 转写
  const transcriptState = useMediaTranscript({
    resourceId,
    aliasIds: [sourceId],
  });
  const transcriptStateRef = useRef(transcriptState);
  transcriptStateRef.current = transcriptState;
  const { transcript, estimate, estimating, starting, cancelling } = transcriptState;
  const segments = useMemo(() => transcript?.segments ?? [], [transcript]);
  const status = transcript?.status ?? 'none';
  const running = status === 'running' || status === 'queued';
  const isIndexingOnly = running && transcript?.progress?.stage === 'indexing';
  const displaySegments = useMemo(() => selectDisplaySegments(segments), [segments]);
  const hasTranscript = displaySegments.length > 0;
  const hasDoneSegments = useMemo(() => segments.some((s) => s.status === 'done'), [segments]);
  const hasReadyTranscriptForHandout = hasDoneSegments && (!running || isIndexingOnly);

  const [panelPref, setPanelPref] = useState<boolean | null>(null);
  // 子应用分段面板始终可用（无字幕时字幕分区给出转写 / 导入入口）；手机布局下不可收起
  const panelOpen = companion
    ? (panelPref ?? true) || !sideLayout
    : (panelPref ?? true) && (hasTranscript || running);

  // ---------------------------------------------------------------- 字幕轨（视频）
  const { trackSrc, trackRef, captionsOn, toggleCaptions } = useTranscriptTrack(segments, isVideo && !embedPlayback);

  // ---------------------------------------------------------------- 播放状态 / 跟随高亮
  const [isReady, setIsReady] = useState(false);
  const [canSeek, setCanSeek] = useState(false);
  const [activeSegmentIdx, setActiveSegmentIdx] = useState(-1);
  const segmentsForActiveRef = useRef(displaySegments);
  segmentsForActiveRef.current = displaySegments;
  const [backgroundPlayback, setBackgroundPlaybackState] = useState(readBackgroundPlayback);
  const allowBackgroundPlayback = !isVideo || backgroundPlayback;
  const lastTimeRef = useRef(0);
  const lastPlayingRef = useRef(false);
  const [lastRecordedSeconds, setLastRecordedSeconds] = useState(0);

  // 同一条目换播放地址（切清晰度 / 登录换代）：播放器按新地址重建，记下位置与播放状态，
  // 新播放器就绪后恢复。必须在渲染期记录——新播放器挂载时会先回报 0 秒覆盖 lastTimeRef。
  const pendingRestoreRef = useRef<{ time: number; play: boolean; armed: boolean } | null>(null);
  const prevPlayerRef = useRef({ resourceId, src: playerSrc });
  if (prevPlayerRef.current.src !== playerSrc) {
    pendingRestoreRef.current =
      prevPlayerRef.current.resourceId === resourceId && lastTimeRef.current > 0
        ? { time: lastTimeRef.current, play: lastPlayingRef.current, armed: false }
        : null;
    prevPlayerRef.current = { resourceId, src: playerSrc };
    if (isReady) setIsReady(false);
    if (canSeek) setCanSeek(false);
  }

  const externalSeekRef = useRef(false);
  const focusRequestRef = useRef<ReturnType<typeof useMediaFocusListener>[0]>(null);
  const { onStatus: onProgressStatus, onManualSeek, resumedFromRef } = useMediaProgressSync({
    resourceId,
    enabled: !embedPlayback,
    isActive,
    onProgressSettled: companion?.onProgressSettled,
    onResumed: (seconds) => {
      if (isActive) showGlobalNotification(
        'info',
        t('learningHub:mediaTranscript.resumed', { time: formatMediaRefTimestamp(seconds) }),
      );
    },
    onProgressError: (operation, seconds) => {
      if (operation === 'read' && !isActive) return;
      showGlobalNotification('warning', operation === 'read'
        ? t('learningHub:mediaTranscript.progressReadFailed', { name: fileName })
        : t('learningHub:mediaTranscript.progressWriteFailed', { name: fileName, time: formatMediaRefTimestamp(seconds) }));
    },
    handleRef,
    hasExternalSeek: () =>
      externalSeekRef.current || Boolean(focusRequestRef.current && !focusRequestRef.current.isStale?.()),
  });

  const recomputeActive = useCallback((timeSec: number) => {
    const list = segmentsForActiveRef.current;
    const i = findActiveSegmentIndex(list, timeSec * 1000);
    const seg = i >= 0 ? list[i] : null;
    // 落在段间空白超过 3s 时不高亮上一段
    const idx = seg && timeSec * 1000 <= seg.endMs + 3000 ? seg.idx : -1;
    setActiveSegmentIdx((prev) => (prev === idx ? prev : idx));
  }, []);

  // ---------------------------------------------------------------- 讲义章节（仅音视频学习页）
  const chapters = useMediaChapters(resourceId, Boolean(companion));
  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;
  const [currentChapterIndex, setCurrentChapterIndex] = useState(-1);
  useEffect(() => {
    setCurrentChapterIndex(chapterIndexAt(chapters, lastTimeRef.current));
  }, [chapters]);

  // ---------------------------------------------------------------- 课中检查点（仅音视频学习页）
  const { checkpoints, recordResult: recordCheckpointResult } = useMediaCheckpoints(resourceId, Boolean(companion));
  const checkpointsRef = useRef(checkpoints);
  checkpointsRef.current = checkpoints;
  const promptedCheckpointsRef = useRef(new Set<string>());
  const [activeCheckpoint, setActiveCheckpoint] = useState<MediaCheckpoint | null>(null);
  const [pauseAtCheckpoints, setPauseAtCheckpointsState] = useState(readPauseAtCheckpoints);
  const pauseAtCheckpointsRef = useRef(pauseAtCheckpoints);
  pauseAtCheckpointsRef.current = pauseAtCheckpoints;
  const setPauseAtCheckpoints = useCallback((value: boolean) => {
    setPauseAtCheckpointsState(value);
    writePauseAtCheckpoints(value);
  }, []);
  useEffect(() => {
    promptedCheckpointsRef.current = new Set();
    setActiveCheckpoint(null);
  }, [resourceId]);

  const handleStatusChange = useCallback(
    (s: MediaPlayerStatus) => {
      setCanSeek(s.canSeek ?? s.isReady);
      const restore = pendingRestoreRef.current;
      if (restore) {
        // 旧播放器卸载前可能还会回报一次就绪状态：等新播放器先回报「未就绪」再恢复
        if (!s.isReady) restore.armed = true;
        else if (restore.armed) {
          pendingRestoreRef.current = null;
          const handle = handleRef.current;
          if (handle) {
            handle.seekTo(restore.time);
            if (restore.play && (isActive || allowBackgroundPlayback)) handle.play();
          }
          lastTimeRef.current = restore.time;
          lastPlayingRef.current = restore.play && (isActive || allowBackgroundPlayback);
          setIsReady(true);
          return;
        }
        // 恢复前不让新播放器的 0 秒覆盖进度与跟随高亮
        if (!s.isReady) {
          onProgressStatus(s);
          setIsReady(false);
          return;
        }
      }
      const previousTime = lastTimeRef.current;
      lastTimeRef.current = s.pendingSeek ?? s.currentTime;
      lastPlayingRef.current = s.isPlaying;
      const flooredSeconds = Math.floor(s.currentTime);
      if (flooredSeconds > 0) {
        setLastRecordedSeconds((prev) => (prev === flooredSeconds ? prev : flooredSeconds));
      }
      setIsReady((prev) => (prev === s.isReady ? prev : s.isReady));
      recomputeActive(s.currentTime);
      onProgressStatus(s);
      if (chaptersRef.current.length > 0) {
        const chapterIndex = chapterIndexAt(chaptersRef.current, s.currentTime);
        setCurrentChapterIndex((prev) => (prev === chapterIndex ? prev : chapterIndex));
      }
      if (s.isPlaying && checkpointsRef.current.length > 0) {
        // 答对过的不再打断；答错的回看后再播到会再问一次
        const open = checkpointsRef.current.filter((cp) => checkpointState(cp) !== 'correct');
        const crossed = findCrossedCheckpoint(open, previousTime, s.currentTime, promptedCheckpointsRef.current);
        if (crossed) {
          promptedCheckpointsRef.current.add(crossed.questionId);
          setActiveCheckpoint(crossed);
          if (pauseAtCheckpointsRef.current) handleRef.current?.pause();
        }
      }
    },
    [recomputeActive, onProgressStatus, isActive, allowBackgroundPlayback],
  );

  useEffect(() => {
    recomputeActive(lastTimeRef.current);
  }, [displaySegments, recomputeActive]);

  const pulseNonceRef = useRef(0);
  const [pulsedCue, setPulsedCue] = useState<{ startMs: number; nonce: number } | null>(null);
  const handleManualSeek = useCallback(() => {
    externalSeekRef.current = true;
    pendingRestoreRef.current = null;
    setPulsedCue(null);
    onManualSeek();
  }, [onManualSeek]);

  const seekToSegment = useCallback((seg: TranscriptSegment) => {
    const handle = handleRef.current;
    if (!handle) return;
    handleManualSeek();
    // Chromium can leave the preceding WebVTT cue painted when both cues
    // share a boundary. Land inside the requested cue at millisecond precision.
    const sharedBoundary = seg.endMs - seg.startMs > 1 &&
      segmentsForActiveRef.current.some((previous) => previous.endMs === seg.startMs);
    handle.seekTo((seg.startMs + (sharedBoundary ? 1 : 0)) / 1000);
    handle.play();
  }, [handleManualSeek]);

  const triggerCuePulse = useCallback((seconds: number) => {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    setPulsedCue({
      startMs: Math.max(0, Math.round(seconds * 1000)),
      nonce: ++pulseNonceRef.current,
    });
  }, []);
  useEffect(() => {
    setPulsedCue(null);
  }, [resourceId]);

  // ---------------------------------------------------------------- 引用跳转（media-ref:focus）
  // 只有可见（活跃）实例响应：学习资源页保活的隐藏标签不能抢走跳转并在后台出声；
  // 派发方带回执重发，目标标签激活后自然命中
  const takePendingSeek = useCallback(() => takePendingMediaFocus(
    (id) => matchesMediaFocusTarget(id, { nodeId: resourceId, nodeSourceId: sourceId, nodePath }),
    focusScopeId,
  ), [resourceId, sourceId, nodePath, focusScopeId]);

  const [focusRequest, handleFocusHandled] = useMediaFocusListener({
    enabled: isActive,
    focusScopeId,
    nodeId: resourceId,
    nodeSourceId: sourceId,
    nodePath,
  });
  focusRequestRef.current = focusRequest;

  useEffect(() => {
    if (!isActive || !focusRequest || focusRequest.isStale?.()) return;
    // 等待元数据时由 hasExternalSeek 暂停续播，失效的请求不应永久阻止恢复。
    pendingRestoreRef.current = null;
    setPanelPref(true);
    companion?.onActiveTabChange(MEDIA_STUDY_TRANSCRIPT_TAB);
  }, [focusRequest, companion, isActive]);

  useEffect(() => {
    if (!focusRequest) return;
    if (!isActive || focusRequest.isStale?.()) {
      handleFocusHandled(focusRequest.requestId, false);
      return;
    }
    const handle = handleRef.current;
    if (!handle || !canSeek) return;
    externalSeekRef.current = true;
    pendingRestoreRef.current = null;
    setPanelPref(true);
    companion?.onActiveTabChange(MEDIA_STUDY_TRANSCRIPT_TAB);
    handle.seekTo(focusRequest.seconds);
    lastTimeRef.current = focusRequest.seconds;
    recomputeActive(focusRequest.seconds);
    triggerCuePulse(focusRequest.seconds);
    if (focusRequest.play) handle.play();
    // 回执路径已兑现：丢弃本资源的待兑现意图，避免就绪兜底再 seek 一次
    takePendingSeek();
    handleFocusHandled(focusRequest.requestId, true);
  }, [focusRequest, isActive, canSeek, handleFocusHandled, takePendingSeek, companion, recomputeActive, triggerCuePulse]);

  // 冷启动兜底：引用点击后视图晚于重发 / 回执窗口才就绪时，领取待兑现的跳转意图
  useEffect(() => {
    if (!isActive || !canSeek) return;
    const handle = handleRef.current;
    if (!handle) return;
    const seconds = takePendingSeek();
    if (seconds === null) return;
    externalSeekRef.current = true;
    pendingRestoreRef.current = null;
    setPanelPref(true);
    companion?.onActiveTabChange(MEDIA_STUDY_TRANSCRIPT_TAB);
    handle.seekTo(seconds);
    lastTimeRef.current = seconds;
    recomputeActive(seconds);
    triggerCuePulse(seconds);
    handle.play();
  }, [isActive, canSeek, takePendingSeek, companion, recomputeActive, triggerCuePulse]);

  // ---------------------------------------------------------------- 跨插件互操作（Interop Protocol v1）
  // 「划选即入图」：点选 / 划选字幕即送入当前导图或笔记（会话级，换条目复位）
  const [autoExcerptActive, setAutoExcerptActive] = useState(false);
  // 定位脉冲请求：nonce 单调递增，TranscriptPanel 据此滚动并高亮对应字幕段
  useEffect(() => {
    setAutoExcerptActive(false);
  }, [resourceId]);

  const interopIds = useMemo(
    () => Array.from(new Set([resourceId, sourceId].filter((id): id is string => Boolean(id && id.trim())))),
    [resourceId, sourceId],
  );
  const interopKey = JSON.stringify(interopIds);
  const anchorPulsedCue = useMediaAnchorReveal({
    resourceId,
    resourceIds: interopIds,
    rootRef,
    canSeek,
    isActive,
    onRequest: () => {
      // 即使元数据尚未就绪，也必须让引用定位优先于断点续播 / 清晰度恢复。
      externalSeekRef.current = true;
      pendingRestoreRef.current = null;
      setPanelPref(true);
      companion?.onActiveTabChange(MEDIA_STUDY_TRANSCRIPT_TAB);
    },
    onSeek: (seconds) => {
      const handle = handleRef.current;
      if (!handle) return false;
      const element = handle.getElement();
      if (element && element.readyState < HTMLMediaElement.HAVE_METADATA) return false;
      handle.seekTo(seconds);
      lastTimeRef.current = seconds;
      recomputeActive(seconds);
      takePendingSeek();
      return true;
    },
  });
  useEffect(() => {
    if (!anchorPulsedCue) return;
    setPulsedCue({
      startMs: anchorPulsedCue.startMs,
      nonce: ++pulseNonceRef.current,
    });
  }, [anchorPulsedCue]);

  // 字幕段反向链接：查询 + 订阅变更（查询序号防止旧响应覆盖新结果）
  const [mediaEdges, setMediaEdges] = useState<AnchorEdgeRecord[]>([]);
  useEffect(() => {
    setMediaEdges([]);
    // 反向链接只挂在字幕段上：没有字幕时不查询（也不产生多余的 IPC）
    if (interopIds.length === 0 || !hasTranscript) return;
    const kernel = getAppKernel();
    const ids = interopIds;
    const idSet = new Set(ids);
    let disposed = false;
    let querySeq = 0;
    const load = () => {
      const seq = ++querySeq;
      void kernel.anchors
        .queryAnchorEdgesByTarget({ targetResourceIds: ids, targetKind: 'media' })
        .then((edges) => {
          if (!disposed && seq === querySeq) setMediaEdges(edges);
        })
        .catch(() => {
          // 反向链接是增强信息：查询失败保持现状
        });
    };
    load();
    const unsubscribe = kernel.anchors.subscribeAnchorEdgesChanged((detail) => {
      if (detail.targetResourceIds.length === 0 || detail.targetResourceIds.some((id) => idSet.has(id))) load();
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- interopKey 是 interopIds 的稳定摘要
  }, [interopKey, hasTranscript]);
  const cueBacklinks = useMemo(
    () => groupMediaAnchorEdgesByCue(displaySegments, mediaEdges),
    [displaySegments, mediaEdges],
  );
  const cueBranchTints = useMemo(
    () => resolveCueBranchTintMap(mediaEdges, displaySegments, { dark: tintDark }),
    [mediaEdges, displaySegments, tintDark],
  );
  const getVideoElement = useCallback((): HTMLVideoElement | null => {
    const el = handleRef.current?.getElement();
    return typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement ? el : null;
  }, []);
  const transcriptInterop = useMemo(
    () => ({ resourceId, aliasResourceId: sourceId, mediaTitle: fileName, autoExcerptActive, getVideoElement }),
    [resourceId, sourceId, fileName, autoExcerptActive, getVideoElement],
  );

  useEffect(() => {
    setLastRecordedSeconds(0);
  }, [resourceId]);
  useEffect(() => {
    if (!embedPlayback) return;
    const candidate = Math.floor(
      lastTimeRef.current > 0 ? lastTimeRef.current : (resumedFromRef.current ?? 0),
    );
    if (candidate > 0) {
      setLastRecordedSeconds((prev) => (prev === candidate ? prev : candidate));
    }
  }, [embedPlayback, resumedFromRef]);

  // ---------------------------------------------------------------- 字幕导入覆盖确认 & 资料库字幕选择
  const [pendingImport, setPendingImport] = useState<File | string | null>(null);
  const [importing, setImporting] = useState(false);
  const importingRef = useRef(false);
  const showTranscriptPanel = hasTranscript || running || status === 'partial' || status === 'failed';
  const readFailed = Boolean(transcriptState.error && (status === 'none' || status === 'completed'));
  const importBlocked = running || estimating || starting || transcriptState.loading || readFailed;
  const importBlockedRef = useRef(importBlocked);
  importBlockedRef.current = importBlocked;
  const disableImport = importBlocked || importing;
  const [librarySubtitleOpen, setLibrarySubtitleOpen] = useState(false);
  const [librarySubtitles, setLibrarySubtitles] = useState<DstuNode[]>([]);
  const [librarySubtitlesLoading, setLibrarySubtitlesLoading] = useState(false);
  const [librarySubtitlesError, setLibrarySubtitlesError] = useState<string | null>(null);
  const [librarySubtitleQuery, setLibrarySubtitleQuery] = useState('');
  const [importingLibraryNodeId, setImportingLibraryNodeId] = useState<string | null>(null);
  const librarySubtitleLoadSeqRef = useRef(0);

  // ---------------------------------------------------------------- 转写动作
  const [confirmOpen, setConfirmOpen] = useState(false);

  const handleTranscribeClick = useCallback(async () => {
    const result = await transcriptState.requestEstimate();
    if (result.ok) {
      setConfirmOpen(true);
    } else {
      showGlobalNotification('error', result.error ?? '', t('learningHub:mediaTranscript.estimateFailed'));
    }
  }, [transcriptState, t]);

  const handleConfirmStart = useCallback(async () => {
    const result = await transcriptState.start();
    setConfirmOpen(false);
    if (result.ok) {
      setPanelPref(true);
    } else {
      showGlobalNotification('error', result.error ?? '', t('learningHub:mediaTranscript.startFailed'));
    }
  }, [transcriptState, t]);

  /** 重试失败段：已有计划与费用确认过，直接续做（后端跳过已完成段） */
  const handleRetry = useCallback(async () => {
    const result = await transcriptState.start();
    if (!result.ok) {
      showGlobalNotification('error', result.error ?? '', t('learningHub:mediaTranscript.startFailed'));
    }
  }, [transcriptState, t]);

  const handleCancel = useCallback(() => {
    void transcriptState.cancel();
  }, [transcriptState]);

  const subtitleInputRef = useRef<HTMLInputElement>(null);
  const submitSubtitleImport = useCallback(async (source: File | string, confirmed?: readonly TranscriptSegment[]) => {
    if (importingRef.current) return;
    // 选择文件、解析和暂存期间，字幕可能刚读完或被另一个窗口更新。
    const canReplace = () => {
      if (!rootRef.current) return false;
      if (importBlockedRef.current) {
        showGlobalNotification('error', t('learningHub:mediaTranscript.importUnavailable'));
        return false;
      }
      const current = transcriptStateRef.current.transcript?.segments;
      if (current?.length && !matchesConfirmedSubtitles(current, confirmed)) {
        setPendingImport(source);
        return false;
      }
      return true;
    };
    if (!canReplace()) return;
    importingRef.current = true;
    setImporting(true);
    let uploadId: string | undefined;
    try {
      let path: string;
      if (typeof source === 'string') {
        path = source;
      } else {
        uploadId = await stageBlobUpload(source, { name: source.name });
        if (!canReplace()) return;
        path = `dstu-staged:${uploadId}`;
      }
      const count = await transcriptStateRef.current.importFromPath(path);
      uploadId = undefined;
      setPanelPref(true);
      showGlobalNotification('success', t('learningHub:mediaTranscript.importSuccess', { count }));
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error), t('learningHub:mediaTranscript.importFailed'));
    } finally {
      importingRef.current = false;
      setImporting(false);
      if (uploadId) await abortStagedUpload(uploadId);
    }
  }, [t]);

  const importSubtitleFile = useCallback(async (file: File) => {
    let uploadFile: File;
    try {
      if (file.size > 20 * 1024 * 1024) {
        throw new Error(t('learningHub:mediaTranscript.importTooLarge', { defaultValue: '字幕文件大小不能超过 20 MB。' }));
      }
      uploadFile = await normalizeSubtitleFileForImport(file);
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error), t('learningHub:mediaTranscript.importFailed'));
      return;
    }
    await submitSubtitleImport(uploadFile);
  }, [submitSubtitleImport, t]);

  const handleImport = useCallback(async () => {
    if (usesAndroidSaf() || isWebUiShell() || !isTauriEnvironment()) {
      subtitleInputRef.current?.click();
      return;
    }
    try {
      const path = await fileManager.pickSingleFile({
        filters: [
          {
            name: t('learningHub:mediaTranscript.importFilterName'),
            extensions: ['srt', 'vtt', 'ass', 'txt', 'json'],
          },
        ],
      });
      if (!path) return;
      if (!isSupportedSubtitleFileName(path)) {
        throw new Error(UNSUPPORTED_SUBTITLE_FORMAT_ERROR);
      }
      await submitSubtitleImport(path);
    } catch (err: unknown) {
      showGlobalNotification('error', getErrorMessage(err), t('learningHub:mediaTranscript.importFailed'));
    }
  }, [t, submitSubtitleImport]);

  const loadLibrarySubtitles = useCallback(async () => {
    const seq = ++librarySubtitleLoadSeqRef.current;
    setLibrarySubtitlesLoading(true);
    setLibrarySubtitlesError(null);
    try {
      const result = await dstu.list('/', { typeFilter: 'file', recursive: true });
      if (seq !== librarySubtitleLoadSeqRef.current) return;
      if (!result.ok) {
        setLibrarySubtitlesError(
          result.error.toUserMessage?.() || t('learningHub:mediaTranscript.libraryPickerLoadFailed'),
        );
        return;
      }
      const items = (result.value ?? [])
        .filter(isLibrarySubtitleNode)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.name.localeCompare(b.name));
      setLibrarySubtitles(items);
    } catch (err: unknown) {
      if (seq !== librarySubtitleLoadSeqRef.current) return;
      setLibrarySubtitlesError(getErrorMessage(err) || t('learningHub:mediaTranscript.libraryPickerLoadFailed'));
    } finally {
      if (seq === librarySubtitleLoadSeqRef.current) {
        setLibrarySubtitlesLoading(false);
      }
    }
  }, [t]);

  const handleOpenLibrarySubtitles = useCallback(() => {
    setLibrarySubtitleQuery('');
    setLibrarySubtitleOpen(true);
    void loadLibrarySubtitles();
  }, [loadLibrarySubtitles]);

  const handleSelectLibrarySubtitle = useCallback(async (node: DstuNode) => {
    if (importingLibraryNodeId) return;
    setImportingLibraryNodeId(node.id);
    const mimeType = resolveSubtitleMimeType(node.name);
    try {
      let blob: Blob | null = null;
      try {
        const direct = await invoke<{ content: string | null; found: boolean }>('vfs_get_file_content', {
          fileId: node.id,
        });
        if (direct?.found && typeof direct.content === 'string') {
          try {
            blob = base64ToBlob(direct.content, mimeType);
          } catch {
            blob = new Blob([direct.content], { type: mimeType });
          }
        }
      } catch {
        // 回退 dstu.getContent
      }

      if (!blob) {
        const res = await dstu.getContent(node.path || `/${node.id}`);
        if (res.ok && res.value !== undefined) {
          blob = typeof res.value === 'string'
            ? new Blob([res.value], { type: mimeType })
            : res.value;
        }
      }

      if (!blob) {
        throw new Error(t('learningHub:mediaTranscript.libraryPickerReadFailed'));
      }

      const subtitleFile = new File([blob], node.name, { type: mimeType });
      setLibrarySubtitleOpen(false);
      await importSubtitleFile(subtitleFile);
    } catch (err: unknown) {
      showGlobalNotification(
        'error',
        getErrorMessage(err),
        t('learningHub:mediaTranscript.libraryPickerReadFailed'),
      );
    } finally {
      setImportingLibraryNodeId(null);
    }
  }, [importSubtitleFile, importingLibraryNodeId, t]);

  const filteredLibrarySubtitles = useMemo(() => {
    const q = librarySubtitleQuery.trim().toLowerCase();
    if (!q) return librarySubtitles;
    return librarySubtitles.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        (item.path ?? '').toLowerCase().includes(q),
    );
  }, [librarySubtitles, librarySubtitleQuery]);

  const handleOpenAsrSettings = useCallback(() => {
    setConfirmOpen(false);
    transcriptStateRef.current.clearEstimate();
    setPendingSettingsRoute({ tab: 'models' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'models' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
  }, []);

  // ---------------------------------------------------------------- B 站字幕 / 在 B 站打开
  const [bilibiliDialogOpen, setBilibiliDialogOpen] = useState(false);
  const bilibiliDialogMode = useMemo<BilibiliLinkDialogMode>(
    () =>
      bilibili
        ? { kind: 'refetch', resourceId, name: fileName, url: bilibili.url, page: bilibili.page }
        : { kind: 'attach', resourceId, name: fileName },
    [bilibili, resourceId, fileName],
  );
  const handleBilibiliDone = useCallback(
    (result: { segments: number }) => {
      void transcriptStateRef.current.refresh();
      setPanelPref(true);
      showGlobalNotification('success', t('learningHub:mediaBilibili.attached', { count: result.segments }));
    },
    [t],
  );
  const handleOpenOnBilibili = useCallback(() => {
    if (!bilibili) return;
    void openUrl(buildBilibiliPageUrl(bilibili, lastTimeRef.current));
  }, [bilibili]);

  const handleExport = useCallback(
    async (format: TranscriptExportFormat) => {
      try {
        const base = fileName.replace(/\.[^.]+$/, '') || 'transcript';
        if (usesAndroidSaf()) {
          const staged = `/deep-student/recovery/exports/${crypto.randomUUID()}.${format}`;
          await transcriptStateRef.current.exportToPath(format, staged);
          if (!await saveAndroidStagedFile(staged, `${base}.${format}`, format === 'vtt' ? 'text/vtt' : 'text/plain')) return;
          showGlobalNotification('success', t('learningHub:mediaTranscript.exportSuccess'));
          return;
        }
        if (readShellPlatform()?.kind === 'mobile' || isWebUiShell() || !isTauriEnvironment()) {
          const saved = await fileManager.saveTextFile({
            defaultFileName: `${base}.${format}`,
            content: formatTranscriptForWebExport(transcriptStateRef.current.transcript?.segments ?? [], format),
            filters: [{ name: format.toUpperCase(), extensions: [format] }],
          });
          if (!saved.canceled) showGlobalNotification('success', t('learningHub:mediaTranscript.exportSuccess'));
          return;
        }
        const dest = await fileManager.pickSavePath({
          defaultFileName: `${base}.${format}`,
          filters: [{ name: format.toUpperCase(), extensions: [format] }],
        });
        if (!dest) return;
        await transcriptStateRef.current.exportToPath(format, dest);
        showGlobalNotification('success', t('learningHub:mediaTranscript.exportSuccess'));
      } catch (err: unknown) {
        showGlobalNotification('error', getErrorMessage(err), t('learningHub:mediaTranscript.exportFailed'));
      }
    },
    [fileName, t],
  );

  // ---------------------------------------------------------------- 截帧 → 引用到聊天
  const { referenceToChat } = useReferenceToChat();
  const [capturing, setCapturing] = useState(false);
  const handleCaptureFrame = useCallback(async () => {
    const el = handleRef.current?.getElement();
    if (!(el instanceof HTMLVideoElement)) return;
    setCapturing(true);
    try {
      const seconds = el.currentTime;
      const timestamp = formatMediaRefTimestamp(seconds);
      const blob = await captureVideoFrame(el);
      const name = frameFileName(fileName, timestamp);
      const uploaded = await uploadAttachmentBlob(blob, {
        name,
        mimeType: 'image/png',
        type: 'image',
      });
      // 模型只看到一张图时不知道老师此刻在讲什么：附上前后 30 秒字幕（图片上下文定义消费）
      const excerpt = formatTranscriptLines(segmentsInWindow(
        segments,
        (seconds - FRAME_CONTEXT_RADIUS_SECONDS) * 1000,
        (seconds + FRAME_CONTEXT_RADIUS_SECONDS) * 1000,
      ));
      await referenceToChat({
        sourceType: 'image',
        sourceId: uploaded.sourceId,
        metadata: {
          title: t('learningHub:mediaTranscript.frameTitle', { name: fileName, time: timestamp }),
          mimeType: 'image/png',
          size: blob.size,
          mediaResourceId: resourceId,
          mediaSeconds: Math.floor(seconds),
          ...(excerpt ? { mediaTranscriptExcerpt: excerpt } : {}),
        },
      });
    } catch (err: unknown) {
      const code = err instanceof CaptureFrameError ? err.code : null;
      const message =
        code === 'not_ready'
          ? t('learningHub:mediaTranscript.captureNotReady')
          : code === 'tainted'
            ? t('learningHub:mediaTranscript.captureTainted')
            : getErrorMessage(err);
      showGlobalNotification('error', message, t('learningHub:mediaTranscript.captureFailed'));
    } finally {
      setCapturing(false);
    }
  }, [fileName, referenceToChat, resourceId, segments, t]);

  // ---------------------------------------------------------------- 字幕选段 → 引用到对话 / 制卡
  // 学习页（有 companion）新开课程对话（附媒体 + 课程学习技能，同问答分区）；
  // 资源库 / 聊天右侧面板预填当前对话的输入框（同 PDF 划词「添加到聊天」）。
  const handleQuoteSelection = useCallback((selected: TranscriptSegment[]) => {
    const quote = buildTranscriptQuote(resourceId, selected);
    if (!quote) return;
    const title = fileName.replace(/\.[^.]+$/, '') || fileName;
    const text = `${t('learningHub:mediaTranscript.quoteIntro', { name: title, ref: quote.marker })}\n${quote.quote}\n\n`;
    if (!companion) {
      sendSelectionToChatInput({ text, sourceName: fileName });
      return;
    }
    void import('@/features/media-studio/mediaChat')
      .then(({ startMediaChat }) => startMediaChat({ resourceId, name: fileName, prompt: text, referenceToChat }))
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err), t('learningHub:mediaTranscript.quoteFailed'));
      });
  }, [companion, fileName, referenceToChat, resourceId, t]);

  const toggleBackgroundPlayback = useCallback(() => {
    const next = !backgroundPlayback;
    setBackgroundPlaybackState(next);
    writeBackgroundPlayback(next);
  }, [backgroundPlayback]);

  const saveAsNoteFlow = useSaveAsNoteFlow({ openSource: 'media-transcript' });

  const handleCardsFromSelection = useCallback((selected: TranscriptSegment[]) => {
    void makeMediaCards({
      resourceId,
      aliasResourceId: sourceId,
      fileName,
      segments: selected,
      extraRequirements: t('learningHub:mediaCards.selectionRequirement'),
      maxCards: Math.min(10, Math.max(3, Math.ceil(selected.length / 3))),
      t,
    });
  }, [fileName, resourceId, sourceId, t]);

  const handleTranslateSelection = useCallback((selected: TranscriptSegment[], selectedText?: string) => {
    const quote = buildTranscriptQuote(resourceId, selected);
    const snippet = (selectedText?.trim() || selected.map((s) => s.text.trim()).filter(Boolean).join('\n')).trim();
    if (!snippet) return;
    const title = fileName.replace(/\.[^.]+$/, '') || fileName;
    const refPart = quote?.marker ? ` ${quote.marker}` : '';
    const prompt = t('learningHub:mediaTranscript.translatePrompt', {
      name: title,
      ref: refPart,
      text: snippet,
      defaultValue: '请帮我查词翻译并解释以下来自《{{name}}》{{ref}} 的字幕内容（给出准确释义、重点词汇与简要例句）：\n\n{{text}}',
    });
    dispatchAppEvent(APP_EVENTS.PREFILL_CHAT_INPUT, {
      content: prompt,
      autoSend: false,
    });
  }, [fileName, resourceId, t]);

  const handleSaveNoteFromSelection = useCallback((selected: TranscriptSegment[], selectedText?: string) => {
    if (selected.length === 0) return;
    const title = fileName.replace(/\.[^.]+$/, '') || fileName;
    const startClock = formatMediaRefTimestamp(selected[0].startMs / 1000);
    const quote = buildTranscriptQuote(resourceId, selected);
    const bodyLines = selectedText?.trim()
      ? [`- [${startClock}] ${selectedText.trim()}`]
      : selected
          .filter((s) => s.status === 'done' && s.text.trim())
          .map((s) => `- [${formatMediaRefTimestamp(s.startMs / 1000)}] ${s.text.trim()}`);
    if (bodyLines.length === 0) return;
    const content = [
      `## ${title}（${startClock}）`,
      ...(quote?.marker ? ['', quote.marker] : []),
      '',
      ...bodyLines,
    ].join('\n');
    saveAsNoteFlow.start({
      title: `${title} · ${startClock}`,
      content,
      tags: [t('learningHub:mediaTranscript.timestampNoteTag', { defaultValue: '音视频笔记' })],
    });
  }, [fileName, resourceId, saveAsNoteFlow, t]);

  // ---------------------------------------------------------------- 在音视频中学习
  // 交接：本视图暂停（保活的资源库标签不能和学习页同时出声）；正在播放时把当前位置作为
  // 待兑现跳转交给学习页。已挂载的同一条目也要收到定向请求。
  const handleOpenInStudio = useCallback(() => {
    const handle = handleRef.current;
    const el = handle?.getElement();
    const seconds = el && !el.paused ? el.currentTime : null;
    handle?.pause();
    openMediaStudio(resourceId);
    if (seconds === null) return;
    // 工作台挂载时可能再次打开同一条目。只有离开目标条目才撤回这次交接。
    const { activeResourceId } = useMediaStudioNavStore.getState();
    const target = { resourceId, seconds, targetScopeId: MEDIA_STUDIO_FOCUS_SCOPE };
    rememberPendingMediaFocus(resourceId, seconds, target);
    const cancel = requestMediaFocusUntilHandled(target);
    const unsubscribe = useMediaStudioNavStore.subscribe((state) => {
      if (state.activeResourceId === activeResourceId) return;
      cancel();
      unsubscribe();
    });
    window.setTimeout(unsubscribe, PENDING_MEDIA_FOCUS_TTL_MS);
  }, [resourceId]);

  // ---------------------------------------------------------------- 伴随面板（音视频子应用）
  const seekToSeconds = useCallback((seconds: number) => {
    const handle = handleRef.current;
    if (!handle) return;
    handleManualSeek();
    handle.seekTo(seconds);
    handle.play();
  }, [handleManualSeek]);
  const getCurrentTime = useCallback(
    () => handleRef.current?.getElement()?.currentTime ?? lastTimeRef.current,
    [],
  );

  // 进度条：讲义章节画竖线，检查点按作答状态标点，答错的标出回看区间
  const scrubberMarkers = useMemo<MediaScrubberMarker[]>(
    () => [
      ...chapters.map((chapter): MediaScrubberMarker => ({ at: chapter.seconds, kind: 'chapter' })),
      ...checkpoints.map((cp): MediaScrubberMarker => ({ at: cp.seconds, kind: 'checkpoint', state: checkpointState(cp) })),
    ],
    [chapters, checkpoints],
  );
  const currentChapter = currentChapterIndex >= 0 ? chapters[currentChapterIndex] : null;
  const scrubberHighlights = useMemo<MediaScrubberRange[]>(
    () => checkpoints
      .filter((cp) => checkpointState(cp) === 'wrong')
      .map((cp) => ({
        from: Math.max(0, cp.seconds - CHECKPOINT_REWATCH_LEAD_SECONDS),
        to: cp.seconds + WEAK_RANGE_AFTER_SECONDS,
      })),
    [checkpoints],
  );
  const checkpointsDone = useMemo(
    () => checkpoints.filter((cp) => checkpointState(cp) === 'correct').length,
    [checkpoints],
  );
  const openNextCheckpoint = useCallback(() => {
    const next = checkpoints.find((cp) => checkpointState(cp) !== 'correct') ?? checkpoints[0];
    if (next) setActiveCheckpoint(next);
  }, [checkpoints]);
  const rewatchCheckpoint = useCallback((seconds: number) => {
    // 回看后再播到锚点时重新提问
    if (activeCheckpoint) promptedCheckpointsRef.current.delete(activeCheckpoint.questionId);
    setActiveCheckpoint(null);
    seekToSeconds(seconds);
  }, [activeCheckpoint, seekToSeconds]);
  const resumeAfterCheckpoint = useCallback(() => {
    setActiveCheckpoint(null);
    handleRef.current?.play();
  }, []);
  const doneSegments = useMemo(() => segments.filter((s) => s.status === 'done').length, [segments]);
  const companionRenderContext = useMemo<MediaStudyCompanionRenderContext>(
    () => ({
      resourceId,
      kind: contentKind,
      src: playerSrc,
      fileName,
      transcriptStatus: status,
      hasTranscript: hasReadyTranscriptForHandout,
      doneSegments,
      totalSegments: transcript?.progress?.totalSegments || segments.length,
      segments,
      chapters,
      currentChapterIndex,
      seekTo: seekToSeconds,
      getCurrentTime,
    }),
    [resourceId, contentKind, playerSrc, fileName, status, hasReadyTranscriptForHandout, doneSegments, transcript, segments, chapters, currentChapterIndex, seekToSeconds, getCurrentTime],
  );

  // ---------------------------------------------------------------- 渲染
  const transcribeLabel =
    status === 'partial'
      ? t('learningHub:mediaTranscript.retryFailed')
      : status === 'failed'
        ? t('learningHub:mediaTranscript.retry')
        : t('learningHub:mediaTranscript.transcribe');
  const showTranscribeButton = !isLink && !running && status !== 'completed';
  const progress = transcript?.progress ?? null;

  const captionsButton =
    isVideo && trackSrc ? (
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={
          captionsOn
            ? t('learningHub:mediaTranscript.captionsOff')
            : t('learningHub:mediaTranscript.captionsOn')
        }
        aria-pressed={captionsOn}
        title={
          captionsOn
            ? t('learningHub:mediaTranscript.captionsOff')
            : t('learningHub:mediaTranscript.captionsOn')
        }
        onClick={toggleCaptions}
        className={cn(
          'h-8 w-8 text-white hover:bg-[var(--overlay-control-hover)] hover:text-white [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11',
          captionsOn && 'bg-[var(--overlay-control-hover)]',
        )}
      >
        <ClosedCaptioning size={16} weight={captionsOn ? 'fill' : 'regular'} aria-hidden="true" />
      </DsButton>
    ) : null;

  const handleLinkStreamError = useCallback((reason?: MediaPlaybackError) => {
    setLinkFailure(reason === 'timeout' ? t('learningHub:mediaBilibili.playback.loadTimeout') : t('learningHub:mediaBilibili.playback.loadFailed'));
  }, [t]);
  useEffect(() => {
    if (isLink && bilibiliQuality.error && !linkEmbed) handleLinkStreamError();
  }, [isLink, bilibiliQuality.error, linkEmbed, handleLinkStreamError]);
  useEffect(() => { setLinkFailure(null); }, [playerSrc]);

  // ---------------------------------------------------------------- 清晰度（应用内播放）
  const { info: qualityInfo, select: selectQuality } = bilibiliQuality;
  /** 用户刚选的档位：B 站降档时提示一次实际清晰度 */
  const chosenQnRef = useRef<number | null>(null);
  const handleQualityChange = useCallback(
    (qn: number) => {
      chosenQnRef.current = qn;
      selectQuality(qn);
    },
    [selectQuality],
  );
  useEffect(() => {
    const chosen = chosenQnRef.current;
    if (chosen === null || !qualityInfo || qualityInfo.requested !== chosen) return;
    chosenQnRef.current = null;
    if (qualityInfo.current < chosen) {
      const actual = qualityInfo.options.find((o) => o.qn === qualityInfo.current);
      showGlobalNotification(
        'info',
        t('learningHub:mediaBilibili.playback.qualityDowngraded', {
          quality: actual ? shortQualityLabel(actual) : String(qualityInfo.current),
        }),
      );
    }
  }, [qualityInfo, t]);
  const videoQuality = useMemo(
    () =>
      isLink && qualityInfo && qualityInfo.options.length > 0
        ? {
            options: qualityInfo.options.map((o) => ({ value: o.qn, label: shortQualityLabel(o) })),
            value: qualityInfo.current,
            onChange: handleQualityChange,
          }
        : null,
    [isLink, qualityInfo, handleQualityChange],
  );

  const player = bilibili && linkEmbed ? (
    <BilibiliEmbedPlayer
      link={bilibili}
      isActive={isActive}
      handleRef={handleRef}
      onStatusChange={handleStatusChange}
    />
  ) : isLink && !playerSrc ? (
    <div className="flex h-full w-full items-center justify-center bg-black text-white/60" role="status" aria-label={t('common:loading')}>
      <CircleNotch size={24} className="animate-spin" aria-hidden="true" />
    </div>
  ) : isVideo ? (
    <VideoPlayer
      key={playerSrc}
      src={playerSrc}
      sourceSizeBytes={sourceSizeBytes}
      fileName={fileName}
      compatibilityHint={compatibilityHint}
      isActive={isActive}
      allowBackgroundPlayback={allowBackgroundPlayback}
      onError={isLink ? handleLinkStreamError : onError}
      handleRef={handleRef}
      onStatusChange={handleStatusChange}
      onManualSeek={handleManualSeek}
      // In Android WebView, CORS on a local blob can fail the built-in poster before playback starts.
      crossOrigin={playerSrc.startsWith('blob:') ? undefined : 'anonymous'}
      extraControls={captionsButton}
      captionsVisible={Boolean(trackSrc) && captionsOn}
      quality={videoQuality}
      scrubberMarkers={scrubberMarkers}
      scrubberHighlights={scrubberHighlights}
      trackSlot={
        trackSrc ? (
          <track
            ref={trackRef}
            kind="subtitles"
            label={t('learningHub:mediaTranscript.trackLabel')}
            src={trackSrc}
          />
        ) : null
      }
    />
  ) : (
    <AudioPlayer
      key={playerSrc}
      src={playerSrc}
      fileName={fileName}
      meta={meta}
      compatibilityHint={compatibilityHint}
      isActive={isActive}
      allowBackgroundPlayback={allowBackgroundPlayback}
      onError={onError}
      handleRef={handleRef}
      onStatusChange={handleStatusChange}
      onManualSeek={handleManualSeek}
      compact={panelOpen && layout !== 'side'}
      scrubberMarkers={scrubberMarkers}
      scrubberHighlights={scrubberHighlights}
    />
  );

  const showToolbarReadRetry = readFailed && (
    showTranscriptPanel || !companion || !panelOpen || companion.activeTab !== MEDIA_STUDY_TRANSCRIPT_TAB
  );
  const readRetry = (
    <DsButton
      variant="ghost"
      size="sm"
      disabled={transcriptState.loading}
      onClick={() => void transcriptState.refresh()}
      title={t('learningHub:mediaTranscript.readFailed')}
      className="gap-1.5 text-xs"
    >
      <ArrowClockwise size={14} aria-hidden="true" />
      {t('common:retry')}
    </DsButton>
  );
  const showToolbarTranscribe =
    showTranscribeButton && !readFailed
    && (!panelOpen || (status !== 'partial' && status !== 'failed'))
    && !(companion && panelOpen && companion.activeTab === MEDIA_STUDY_TRANSCRIPT_TAB && !hasTranscript);
  const showToolbarRunning = running && !panelOpen;
  const showToolbarAutoExcerpt = hasTranscript;
  const showToolbarCheckpoints = Boolean(companion && checkpoints.length > 0);
  const showToolbarHandout = !companion;
  // B 站降级外链模式下：降级提示条已提供唯一权威「在 B 站打开」入口，移动端工具栏不重复摆放
  const showToolbarBilibiliOpen = isLink && !(embedPlayback && isMobileViewport);
  const showToolbarBilibiliToggle = isLink && !androidEmbed;
  const showToolbarBgListen = isVideo && !embedPlayback;
  const showToolbarCaptureFrame = isVideo && !embedPlayback;
  const showToolbarPanelToggle = companion ? sideLayout : hasTranscript || running;
  const showToolbarOpenInStudio = !companion;

  const hasNonOverflowToolbarItems =
    showToolbarTranscribe
    || showToolbarReadRetry
    || showToolbarRunning
    || showToolbarAutoExcerpt
    || showToolbarCheckpoints
    || showToolbarHandout
    || showToolbarBilibiliOpen
    || showToolbarBilibiliToggle
    || showToolbarBgListen
    || showToolbarCaptureFrame
    || showToolbarPanelToggle
    || showToolbarOpenInStudio
    || hasPreviewToolbarSlots;

  const renderOverflowMenu = useCallback(
    (inMobileHeader: boolean) => (
      <AppMenu mode="dropdown" onOpenChange={(open) => { if (open) syncShellMenuState(); }}>
        <AppMenuTrigger asChild>
          <DsButton
            variant="ghost"
            size={inMobileHeader ? 'icon' : 'sm'}
            iconOnly
            aria-label={t('learningHub:mediaTranscript.more')}
            title={t('learningHub:mediaTranscript.more')}
            data-testid={inMobileHeader ? 'media-mobile-header-more' : undefined}
            className={
              inMobileHeader
                ? 'min-h-[var(--touch-target-size)] min-w-[var(--touch-target-size)]'
                : 'h-8 w-8 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11'
            }
          >
            <DotsThree size={inMobileHeader ? 20 : 18} weight="bold" aria-hidden="true" />
          </DsButton>
        </AppMenuTrigger>
        <AppMenuContent align="end" width={236}>
          <AppMenuItem
            icon={<FileArrowUp size={15} aria-hidden="true" />}
            disabled={disableImport}
            onClick={() => void handleImport()}
          >
            {t('learningHub:mediaTranscript.import')}
          </AppMenuItem>
          <AppMenuItem
            icon={<FolderOpen size={15} aria-hidden="true" />}
            disabled={disableImport}
            onClick={handleOpenLibrarySubtitles}
          >
            {t('learningHub:mediaTranscript.importFromLibrary')}
          </AppMenuItem>
          <AppMenuItem
            icon={<Television size={15} aria-hidden="true" />}
            disabled={disableImport}
            onClick={() => setBilibiliDialogOpen(true)}
          >
            {isLink ? t('learningHub:mediaBilibili.refetch') : t('learningHub:mediaBilibili.fromLink')}
          </AppMenuItem>
          <AppMenuSeparator />
          {(['srt', 'vtt', 'txt'] as const).map((format) => (
            <AppMenuItem
              key={format}
              icon={<FileArrowDown size={15} aria-hidden="true" />}
              disabled={!hasDoneSegments}
              onClick={() => void handleExport(format)}
            >
              {t(
                format === 'srt'
                  ? 'learningHub:mediaTranscript.exportSrt'
                  : format === 'vtt'
                    ? 'learningHub:mediaTranscript.exportVtt'
                    : 'learningHub:mediaTranscript.exportTxt',
              )}
            </AppMenuItem>
          ))}
          {shellMenuState && (shellMenuState.saveCollapsed || shellMenuState.hasOpenExternal || shellMenuState.hasReveal) && (
            <>
              <AppMenuSeparator />
              {shellMenuState.saveCollapsed && (
                <AppMenuItem
                  icon={<FloppyDisk size={15} aria-hidden="true" />}
                  disabled={!shellMenuState.canSave}
                  onClick={() => dispatchShellAction('save')}
                >
                  {t('workbench:filePreview.saveAs')}
                </AppMenuItem>
              )}
              {shellMenuState.hasOpenExternal && (
                <AppMenuItem
                  icon={<ArrowSquareOut size={15} aria-hidden="true" />}
                  disabled={!shellMenuState.canOpenExternal}
                  onClick={() => dispatchShellAction('open')}
                >
                  {t('workbench:filePreview.openExternal')}
                </AppMenuItem>
              )}
              {shellMenuState.hasReveal && (
                <AppMenuItem
                  icon={<FolderOpen size={15} aria-hidden="true" />}
                  disabled={!shellMenuState.canReveal}
                  onClick={() => dispatchShellAction('reveal')}
                >
                  {t('workbench:filePreview.showInFolder')}
                </AppMenuItem>
              )}
            </>
          )}
        </AppMenuContent>
      </AppMenu>
    ),
    [
      dispatchShellAction,
      handleExport,
      handleImport,
      handleOpenLibrarySubtitles,
      hasDoneSegments,
      isLink,
      disableImport,
      shellMenuState,
      syncShellMenuState,
      t,
    ],
  );

  // <768px 移动端且已有全局 UnifiedMobileHeader 时：若次级工具栏只剩唯一溢出菜单，
  // 经 MobileSubviewChrome 宿主并入全局顶栏右侧动作槽，保持单一 useMobileHeader 写者
  const wantsMergeOverflowIntoMobileHeader =
    isMobileViewport &&
    isActive &&
    Boolean(companion) &&
    !hasNonOverflowToolbarItems;

  const mobileHeaderRightAction = useMemo(
    () => (wantsMergeOverflowIntoMobileHeader ? renderOverflowMenu(true) : undefined),
    [wantsMergeOverflowIntoMobileHeader, renderOverflowMenu],
  );

  const noopMobileBack = useCallback(() => undefined, []);
  const hasMobileSubviewHost = useMobileSubviewChrome(
    {
      title: fileName,
      onBack: noopMobileBack,
      rightActions: mobileHeaderRightAction,
    },
    wantsMergeOverflowIntoMobileHeader,
  );
  const mergeOverflowIntoMobileHeader =
    wantsMergeOverflowIntoMobileHeader && hasMobileSubviewHost;

  return (
    <div
      ref={rootRef}
      data-media-source-kind={sourceKind}
      data-background-playback={allowBackgroundPlayback && !embedPlayback}
      className="flex h-full min-h-0 flex-col overflow-hidden bg-background"
    >
      <input
        ref={subtitleInputRef}
        data-testid="media-subtitle-file-input"
        type="file"
        accept=".srt,.vtt,.ass,.txt,.json"
        hidden
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void importSubtitleFile(file);
        }}
      />
      {/* 工具栏：转写入口 / 进度 / 字幕操作 / 截帧（移动端仅剩溢出菜单时并入全局顶栏） */}
      {!mergeOverflowIntoMobileHeader && (
      <div
        role="toolbar"
        data-media-study-toolbar=""
        aria-label={t('learningHub:mediaTranscript.toolbarLabel')}
        className="flex h-11 shrink-0 items-center gap-1 overflow-x-auto scrollbar-none border-b border-border/35 bg-background px-2.5 [@media(pointer:coarse)]:h-14"
      >
        {companion ? (
          <div
            data-media-study-toolbar-leading=""
            className="flex min-w-0 max-w-[42%] shrink items-center gap-1.5 pr-1 empty:hidden"
          />
        ) : null}
        {showToolbarReadRetry && readRetry}
        {showToolbarTranscribe && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => {
              if (status === 'partial' || status === 'failed') void handleRetry();
              else void handleTranscribeClick();
            }}
            disabled={estimating || starting || transcriptState.loading || importing}
            className={cn(toolbarButtonClass, 'gap-1.5 px-2.5 text-xs')}
          >
            {estimating || starting ? (
              <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : status === 'partial' || status === 'failed' ? (
              <ArrowClockwise size={14} aria-hidden="true" />
            ) : (
              <Waveform size={14} aria-hidden="true" />
            )}
            {transcribeLabel}
          </DsButton>
        )}

        {showToolbarRunning && (
          <div className="flex min-w-0 items-center gap-1.5 px-1.5 text-xs text-muted-foreground" role="status" aria-live="polite">
            <CircleNotch size={14} className="shrink-0 animate-spin text-primary motion-reduce:animate-none" aria-hidden="true" />
            <span className="truncate">
              {status === 'queued'
                ? t('learningHub:mediaTranscript.queued')
                : t('learningHub:mediaTranscript.running')}
            </span>
            {progress && progress.totalSegments > 0 && (
              <span className="shrink-0 tabular-nums">
                {t('learningHub:mediaTranscript.progressCount', {
                  completed: progress.completedSegments,
                  total: progress.totalSegments,
                })}
              </span>
            )}
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={handleCancel}
              disabled={cancelling}
              aria-label={t('learningHub:mediaTranscript.cancel')}
              title={t('learningHub:mediaTranscript.cancel')}
              className="h-7 w-7 shrink-0 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11"
            >
              <X size={13} aria-hidden="true" />
            </DsButton>
          </div>
        )}

        {showToolbarAutoExcerpt && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => setAutoExcerptActive((prev) => !prev)}
            aria-pressed={autoExcerptActive}
            aria-label={t('mediaStudio:interop.auto_excerpt')}
            title={t('mediaStudio:interop.auto_excerpt_hint')}
            data-testid="media-auto-excerpt-toggle"
            className={cn(
              toolbarButtonClass,
              'gap-1.5 px-2.5 text-xs',
              autoExcerptActive && 'bg-primary/10 text-primary',
            )}
          >
            <TreeStructure size={14} aria-hidden="true" />
            <span className="max-sm:hidden">{t('mediaStudio:interop.auto_excerpt')}</span>
          </DsButton>
        )}

        <div className="flex-1" />

        {companion && currentChapter && (
          <span
            className="hidden min-w-0 max-w-[16rem] truncate px-1 text-xs text-muted-foreground sm:inline"
            title={currentChapter.title}
            data-media-current-chapter=""
          >
            {t('learningHub:mediaChapters.current', { title: currentChapter.title })}
          </span>
        )}

        {showToolbarCheckpoints && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={openNextCheckpoint}
            title={t('learningHub:mediaCheckpoint.toolbarTitle', { total: checkpoints.length })}
            data-media-checkpoint-toolbar=""
            className={cn(toolbarButtonClass, 'gap-1.5 px-2.5 text-xs tabular-nums')}
          >
            <Target size={14} aria-hidden="true" />
            {t('learningHub:mediaCheckpoint.toolbar', { done: checkpointsDone, total: checkpoints.length })}
          </DsButton>
        )}

        {/* 讲义：字幕 → 抽帧/帧说明 → 大纲 → 分节 → 落为笔记（docs/dev/media-learning §3） */}
        {showToolbarHandout && (
          <HandoutGenerateButton
            resourceId={resourceId}
            kind={contentKind}
            src={src}
            fileName={fileName}
            hasTranscript={hasReadyTranscriptForHandout}
          />
        )}

        {showToolbarBilibiliOpen && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={handleOpenOnBilibili}
            aria-label={t('learningHub:mediaBilibili.openOnBilibili')}
            title={t('learningHub:mediaBilibili.openOnBilibili')}
            className={cn(toolbarButtonClass, 'gap-1.5 px-2.5 text-xs')}
            data-bilibili-open=""
          >
            <ArrowUpRight size={14} aria-hidden="true" />
            <span className="max-sm:hidden">{t('learningHub:mediaBilibili.openOnBilibili')}</span>
          </DsButton>
        )}

        {showToolbarBilibiliToggle && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => {
              setEmbedFallback(false);
              if (linkEmbed) { bilibiliQuality.retry(); setLinkFailure(null); }
              setLinkEmbed((prev) => !prev);
            }}
            className={cn(toolbarButtonClass, 'gap-1.5 px-2.5 text-xs')}
            data-bilibili-playback={linkEmbed ? 'embed' : 'stream'}
          >
            <span>{linkEmbed ? t('learningHub:mediaBilibili.playback.retry') : t('learningHub:mediaBilibili.playback.useEmbed')}</span>
          </DsButton>
        )}

        {showToolbarBgListen && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={toggleBackgroundPlayback}
            aria-pressed={backgroundPlayback}
            aria-label={t('learningHub:mediaPreview.backgroundListen', { defaultValue: '后台听课' })}
            title={t('learningHub:mediaPreview.backgroundListenHint', { defaultValue: '切视图时继续播放音频' })}
            data-testid="media-background-listen-toggle"
            className={cn(
              toolbarButtonClass,
              'gap-1.5 px-2.5 text-xs',
              backgroundPlayback && 'bg-primary/10 text-primary',
            )}
          >
            <Headphones size={14} weight={backgroundPlayback ? 'fill' : 'regular'} aria-hidden="true" />
            <span className="max-sm:hidden">{t('learningHub:mediaPreview.backgroundListen', { defaultValue: '后台听课' })}</span>
          </DsButton>
        )}

        {showToolbarCaptureFrame && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => void handleCaptureFrame()}
            disabled={!isReady || capturing}
            aria-label={t('learningHub:mediaTranscript.captureFrame')}
            title={t('learningHub:mediaTranscript.captureFrame')}
            className={cn(toolbarButtonClass, 'gap-1.5 px-2.5 text-xs')}
          >
            {capturing ? (
              <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <Camera size={14} aria-hidden="true" />
            )}
            <span className="max-sm:hidden">{t('learningHub:mediaTranscript.captureFrameShort')}</span>
          </DsButton>
        )}

        {showToolbarPanelToggle && (
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={() => setPanelPref(!panelOpen)}
            aria-pressed={panelOpen}
            aria-label={
              panelOpen
                ? t('learningHub:mediaTranscript.hidePanel')
                : t('learningHub:mediaTranscript.showPanel')
            }
            title={
              panelOpen
                ? t('learningHub:mediaTranscript.hidePanel')
                : t('learningHub:mediaTranscript.showPanel')
            }
            className={cn(
              'h-8 w-8 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11',
              panelOpen && 'bg-[var(--interactive-hover)] text-primary',
            )}
          >
            <Subtitles size={16} aria-hidden="true" />
          </DsButton>
        )}

        {showToolbarOpenInStudio && (
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={handleOpenInStudio}
            aria-label={t('learningHub:mediaTranscript.openInStudio')}
            title={t('learningHub:mediaTranscript.openInStudio')}
            data-media-open-in-studio=""
            className="h-8 w-8"
          >
            <ArrowSquareOut size={16} aria-hidden="true" />
          </DsButton>
        )}

        {renderOverflowMenu(false)}
        <PreviewEmbeddedToolbarActionsSlot />
      </div>
      )}

      {embedPlayback && bilibili && (
        <div
          role="status"
          data-testid="bilibili-embed-notice"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/35 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            <span className="min-w-0 truncate text-foreground/85" data-bilibili-fallback="">
              {embedFallback
                ? `${bilibiliQuality.error ?? linkFailure ?? t('learningHub:mediaBilibili.playback.loadFailed')} ${t('learningHub:mediaBilibili.playback.fallback')}`
                : t('learningHub:mediaBilibili.playback.embedGuest')}
            </span>
            <span className="hidden shrink-0 text-muted-foreground/80 sm:inline">
              · {t('learningHub:mediaBilibili.playback.embedDegradedNotice')}
            </span>
            {bilibili.page > 0 && (
              <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                {t('learningHub:mediaBilibili.playback.embedPartLabel', { page: bilibili.page })}
                {bilibili.part ? ` · ${bilibili.part}` : ''}
              </span>
            )}
            {lastRecordedSeconds > 0 && (
              <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                {t('learningHub:mediaBilibili.playback.embedLastTime', {
                  time: formatMediaRefTimestamp(lastRecordedSeconds),
                })}
              </span>
            )}
          </div>
          <DsButton
            variant="ghost"
            size="sm"
            onClick={handleOpenOnBilibili}
            className="!h-7 !min-h-0 shrink-0 gap-1 !px-2 text-xs text-primary hover:bg-primary/10"
            data-testid="bilibili-embed-open-original"
          >
            <ArrowUpRight size={13} aria-hidden="true" />
            <span>{t('learningHub:mediaBilibili.openOnBilibili')}</span>
          </DsButton>
        </div>
      )}

      {/* 播放器 + 字幕面板 */}
      <div className={cn('flex min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto', sideLayout ? 'flex-row' : 'flex-col')}>
        <div
          className={cn(
            'relative min-h-0 min-w-0',
            // Keep a 44px target above the 146px touch controls without moving the scrubber.
            isVideo && (layout === 'split-video' || layout === 'short')
              && '[@media(pointer:coarse)]:[&_.media-video-center-play]:!bottom-[max(0px,calc(336px-100%))]',
            !panelOpen || sideLayout
              ? 'flex-1'
              : isVideo
                ? companion
                  // 手机学习页：播放器固定在上方，16:9 且不超过 42% 视口高
                  ? 'aspect-video max-h-[42svh] w-full shrink-0'
                  : 'h-[45%] min-h-[200px] shrink-0'
                : cn('shrink-0', !companion && layout === 'bottom' && 'h-[300px]'),
          )}
        >
          {isLink && !embedPlayback && (bilibiliQuality.error || linkFailure) && <div className="absolute inset-x-0 top-0 z-10 flex flex-wrap items-center gap-2 bg-black/80 px-3 py-2 text-xs text-white" role="alert" data-bilibili-stream-error="">
            <span className="min-w-0 flex-1 break-words">{bilibiliQuality.error ?? linkFailure}</span>
            <DsButton variant="ghost" size="sm" className="text-white" onClick={() => { setLinkFailure(null); bilibiliQuality.retry(); }}><ArrowClockwise size={14} aria-hidden="true" />{t('learningHub:mediaBilibili.playback.retry')}</DsButton>
          </div>}
          {player}
        </div>
        {panelOpen && companion && (
          <section
            aria-label={companion.ariaLabel}
            data-media-study-companion={sideLayout ? 'side' : 'bottom'}
            data-empty-transcript={!showTranscriptPanel && companion.activeTab === MEDIA_STUDY_TRANSCRIPT_TAB ? '' : undefined}
            className={cn(
              'flex min-h-0 min-w-0 flex-col bg-background',
              sideLayout
                ? 'w-[clamp(300px,33%,400px)] shrink-0 border-l border-border/35'
                : 'min-h-0 flex-1 overflow-x-hidden border-t border-border/35 [@media(max-height:480px)]:!min-h-[15rem]',
            )}
          >
            {activeCheckpoint && (
              <MediaCheckpointCard
                key={activeCheckpoint.questionId}
                checkpoint={activeCheckpoint}
                pauseAtCheckpoints={pauseAtCheckpoints}
                onPauseAtCheckpointsChange={setPauseAtCheckpoints}
                onSeek={rewatchCheckpoint}
                onResume={resumeAfterCheckpoint}
                onClose={() => setActiveCheckpoint(null)}
                onAnswered={recordCheckpointResult}
              />
            )}
            <div className="shrink-0 px-3 pb-1 pt-2">
              <SegmentedControl<string>
                ariaLabel={companion.ariaLabel}
                value={companion.activeTab}
                onValueChange={companion.onActiveTabChange}
                options={[
                  { value: MEDIA_STUDY_TRANSCRIPT_TAB, label: t('learningHub:mediaTranscript.panelTitle') },
                  ...companion.tabs.map((tab) => ({ value: tab.id, label: tab.label })),
                ]}
                size="compact"
                stretch
                // 本仓 cn 不做 tailwind-merge：覆盖基元默认宽度需用 important（同 CardsHubTabs）
                className="!flex !w-full !flex-nowrap"
                itemClassName="!flex-1 whitespace-nowrap"
              />
            </div>
            <div
              // Tailwind 的 .flex 会压过 [hidden]，可见性用类切换
              className={cn(
                'min-h-0 flex-1 flex-col',
                companion.activeTab === MEDIA_STUDY_TRANSCRIPT_TAB ? 'flex' : 'hidden',
              )}
              data-media-study-tab={MEDIA_STUDY_TRANSCRIPT_TAB}
            >
              {showTranscriptPanel ? (
                <TranscriptPanel
                  key={resourceId}
                  segments={segments}
                  activeSegmentIdx={activeSegmentIdx}
                  onSeek={seekToSegment}
                  status={status}
                  progress={progress}
                  error={progress?.error ?? transcriptState.error}
                  onCancel={handleCancel}
                  cancelling={cancelling}
                  onRetry={() => void handleRetry()}
                  retrying={starting}
                  layout={sideLayout ? 'side' : 'bottom'}
                  hideTitle
                  bordered={false}
                  className="min-h-0 flex-1"
                  onQuoteSelection={handleQuoteSelection}
                  onMakeCardsFromSelection={handleCardsFromSelection}
                  onTranslateSelection={handleTranslateSelection}
                  onSaveNoteFromSelection={handleSaveNoteFromSelection}
                  interop={transcriptInterop}
                  cueBacklinks={cueBacklinks}
                  cueBranchTints={cueBranchTints}
                  pulsedCue={pulsedCue}
                />
              ) : transcriptState.loading || readFailed ? (
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
                  {transcriptState.loading ? (
                    <CircleNotch size={20} role="status" aria-label={t('common:loading')} className="animate-spin motion-reduce:animate-none" />
                  ) : (
                    <>
                      <p role="alert">{t('learningHub:mediaTranscript.readFailed')}</p>
                      {readRetry}
                    </>
                  )}
                </div>
              ) : (
                <div data-media-empty-state="" className="flex min-h-0 flex-1 flex-col items-center justify-[safe_center] gap-3 overflow-y-auto overscroll-contain px-4 py-4 text-center [&>*]:shrink-0">
                  <Subtitles size={28} weight="regular" className="text-muted-foreground/60" aria-hidden="true" />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground">
                      {t('learningHub:mediaTranscript.emptyTitle')}
                    </p>
                    <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                      {t('learningHub:mediaTranscript.emptyHint')}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {isLink ? (
                      <DsButton
                        variant="primary"
                        size="sm"
                        onClick={() => setBilibiliDialogOpen(true)}
                        disabled={disableImport}
                        className="max-w-full gap-1.5 !whitespace-normal !h-auto min-h-9 py-2"
                      >
                        <Television size={14} aria-hidden="true" />
                        {t('learningHub:mediaBilibili.refetch')}
                      </DsButton>
                    ) : (
                      <DsButton
                        variant="primary"
                        size="sm"
                        onClick={() => void handleTranscribeClick()}
                        disabled={estimating || starting || transcriptState.loading || importing}
                        className="max-w-full gap-1.5 !whitespace-normal !h-auto min-h-9 py-2"
                      >
                        {estimating || starting ? (
                          <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        ) : (
                          <Waveform size={14} aria-hidden="true" />
                        )}
                        {t('learningHub:mediaTranscript.transcribe')}
                      </DsButton>
                    )}
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={() => void handleImport()}
                      disabled={disableImport}
                      className="max-w-full gap-1.5 !whitespace-normal !h-auto min-h-9 py-2"
                    >
                      <FileArrowUp size={14} aria-hidden="true" />
                      {t('learningHub:mediaTranscript.import')}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={handleOpenLibrarySubtitles}
                      disabled={disableImport}
                      data-testid="media-import-library-subtitle"
                      className="max-w-full gap-1.5 !whitespace-normal !h-auto min-h-9 py-2"
                    >
                      <FolderOpen size={14} aria-hidden="true" />
                      {t('learningHub:mediaTranscript.importFromLibrary')}
                    </DsButton>
                    {!isLink && (
                      <DsButton
                        variant="ghost"
                        size="sm"
                        onClick={() => setBilibiliDialogOpen(true)}
                        disabled={disableImport}
                        className="max-w-full gap-1.5 !whitespace-normal !h-auto min-h-9 py-2"
                      >
                        <Television size={14} aria-hidden="true" />
                        {t('learningHub:mediaBilibili.fromLink')}
                      </DsButton>
                    )}
                  </div>
                </div>
              )}
            </div>
            {companion.tabs.map((tab) => (
              // 分区常驻挂载、仅切换可见：讲义生成等进行中的任务不因切换分区被中止
              <div
                key={tab.id}
                className={cn('min-h-0 flex-1 flex-col', companion.activeTab === tab.id ? 'flex' : 'hidden')}
                data-media-study-tab={tab.id}
              >
                {tab.render(companionRenderContext)}
              </div>
            ))}
          </section>
        )}
        {panelOpen && !companion && (
          <TranscriptPanel
            key={resourceId}
            segments={segments}
            activeSegmentIdx={activeSegmentIdx}
            onSeek={seekToSegment}
            status={status}
            progress={progress}
            error={progress?.error ?? transcriptState.error}
            onCancel={handleCancel}
            cancelling={cancelling}
            onRetry={() => void handleRetry()}
            retrying={starting}
            layout={sideLayout ? 'side' : 'bottom'}
            className={cn(
              layout === 'split-audio' ? 'w-1/2 shrink-0'
                : sideLayout ? 'w-[clamp(300px,33%,400px)] shrink-0'
                  : 'min-h-0 min-w-0 flex-1 overflow-x-hidden',
              (layout === 'split-audio' || layout === 'short') && '!min-h-[18rem]',
              layout === 'split-video' && [
                'overflow-y-auto [&>.transcript-results]:min-h-20',
                '[&>[role=toolbar]]:gap-x-1 [&>[role=toolbar]]:px-2 [&>[role=toolbar]>button]:!px-1',
              ],
            )}
            onQuoteSelection={handleQuoteSelection}
            onMakeCardsFromSelection={handleCardsFromSelection}
            onTranslateSelection={handleTranslateSelection}
            onSaveNoteFromSelection={handleSaveNoteFromSelection}
            interop={transcriptInterop}
            cueBacklinks={cueBacklinks}
            cueBranchTints={cueBranchTints}
            pulsedCue={pulsedCue}
          />
        )}
      </div>

      <SaveAsNoteFolderPicker {...saveAsNoteFlow.pickerProps} />

      {/* 从当前资料库选择已有字幕文件（.srt / .vtt / .ass） */}
      <DsDialog open={librarySubtitleOpen} onOpenChange={setLibrarySubtitleOpen}>
        <DsDialogHeader>
          <DsDialogTitle>{t('learningHub:mediaTranscript.libraryPickerTitle')}</DsDialogTitle>
        </DsDialogHeader>
        <DsDialogBody className="flex flex-col gap-3">
          <div className="relative">
            <MagnifyingGlass
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={librarySubtitleQuery}
              onChange={(e) => setLibrarySubtitleQuery(e.target.value)}
              placeholder={t('learningHub:mediaTranscript.libraryPickerSearchPlaceholder')}
              className="pl-9 text-sm [@media(pointer:coarse)]:text-base"
            />
          </div>

          {librarySubtitlesLoading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground" role="status">
              <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <span>{t('learningHub:mediaTranscript.libraryPickerLoading')}</span>
            </div>
          ) : librarySubtitlesError ? (
            <div className="flex flex-col items-center gap-2 py-6 text-center" role="alert">
              <p className="text-xs text-destructive">{librarySubtitlesError}</p>
              <DsButton variant="ghost" size="sm" onClick={() => void loadLibrarySubtitles()}>
                <ArrowClockwise size={14} aria-hidden="true" />
                {t('common:retry')}
              </DsButton>
            </div>
          ) : librarySubtitles.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-6 text-center">
              <FileText size={24} className="text-muted-foreground/50" aria-hidden="true" />
              <p className="text-sm font-medium text-foreground">
                {t('learningHub:mediaTranscript.libraryPickerEmpty')}
              </p>
              <p className="max-w-xs text-xs text-muted-foreground">
                {t('learningHub:mediaTranscript.libraryPickerEmptyHint')}
              </p>
              <DsButton
                variant="ghost"
                size="sm"
                className="mt-1 gap-1.5"
                onClick={() => {
                  setLibrarySubtitleOpen(false);
                  void handleImport();
                }}
              >
                <FileArrowUp size={14} aria-hidden="true" />
                {t('learningHub:mediaTranscript.libraryPickerChooseLocal')}
              </DsButton>
            </div>
          ) : filteredLibrarySubtitles.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {t('learningHub:mediaTranscript.libraryPickerNoMatch')}
            </p>
          ) : (
            <ScrollArea className="max-h-72">
              <div className="space-y-1 pr-2">
                {filteredLibrarySubtitles.map((item) => {
                  const busy = importingLibraryNodeId === item.id;
                  return (
                    <DsButton
                      key={item.id}
                      variant="ghost"
                      size="sm"
                      disabled={Boolean(importingLibraryNodeId)}
                      onClick={() => void handleSelectLibrarySubtitle(item)}
                      data-testid={`library-subtitle-item-${item.id}`}
                      className="w-full justify-start gap-2.5 px-2.5 text-left font-normal"
                    >
                      {busy ? (
                        <CircleNotch size={15} className="shrink-0 animate-spin text-primary" aria-hidden="true" />
                      ) : (
                        <FileText size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                      )}
                      <span className="min-w-0 flex-1 truncate text-sm text-foreground">{item.name}</span>
                    </DsButton>
                  );
                })}
              </div>
            </ScrollArea>
          )}
        </DsDialogBody>
      </DsDialog>

      <BilibiliLinkDialog
        open={bilibiliDialogOpen}
        mode={bilibiliDialogMode}
        onOpenChange={setBilibiliDialogOpen}
        onDone={handleBilibiliDone}
      />

      {/* 费用确认 */}
      <DsAlertDialog
        open={confirmOpen && estimate !== null}
        onOpenChange={(open) => {
          setConfirmOpen(open);
          if (!open) transcriptState.clearEstimate();
        }}
        title={t('learningHub:mediaTranscript.estimateTitle', {
          kind: isVideo
            ? t('learningHub:mediaTranscript.kindVideo')
            : t('learningHub:mediaTranscript.kindAudio'),
        })}
        description={t('learningHub:mediaTranscript.estimateDesc')}
        confirmText={t('learningHub:mediaTranscript.startConfirm')}
        confirmVariant="primary"
        onConfirm={() => void handleConfirmStart()}
        loading={starting}
        disabled={!estimate?.asrConfigured}
      >
        {estimate && (
          <div className="space-y-2">
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-lg bg-muted/50 px-3 py-2.5 text-sm">
              <dt className="text-muted-foreground">{t('learningHub:mediaTranscript.estimateDuration')}</dt>
              <dd className="tabular-nums text-foreground">
                {estimate.durationMs !== null ? formatMediaRefTimestamp(estimate.durationMs / 1000) : '—'}
              </dd>
              <dt className="text-muted-foreground">{t('learningHub:mediaTranscript.estimateSegments')}</dt>
              <dd className="tabular-nums text-foreground">
                {estimate.plannedSegments === null
                  ? '—'
                  : estimate.exact
                    ? String(estimate.plannedSegments)
                    : t('learningHub:mediaTranscript.estimateSegmentsValue', {
                        count: estimate.plannedSegments,
                      })}
              </dd>
              {estimate.asrModel && (
                <>
                  <dt className="text-muted-foreground">{t('learningHub:mediaTranscript.estimateModel')}</dt>
                  <dd className="min-w-0 break-all text-foreground">{estimate.asrModel}</dd>
                </>
              )}
            </dl>
            {!estimate.asrConfigured && (
              <div className="space-y-2 rounded-lg border border-warning/30 bg-warning/10 p-3">
                <p className="text-xs text-warning" role="alert">
                  {t('learningHub:mediaTranscript.estimateNoModel')}
                </p>
                <DsButton
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="media-configure-asr-button"
                  onClick={handleOpenAsrSettings}
                >
                  {t('learningHub:mediaTranscript.goConfigureAsr')}
                </DsButton>
              </div>
            )}
          </div>
        )}
      </DsAlertDialog>

      {/* 字幕导入覆盖确认 */}
      <DsAlertDialog
        open={pendingImport !== null}
        onOpenChange={(open) => { if (!open) setPendingImport(null); }}
        title={t('learningHub:mediaTranscript.importOverwriteTitle', { defaultValue: 'Replace existing subtitles?' })}
        description={t('learningHub:mediaTranscript.importOverwriteDesc', {
          count: segments.length,
          defaultValue: 'Importing will replace the existing {{count}} subtitle cues. This cannot be undone. Continue?',
        })}
        confirmText={t('learningHub:mediaTranscript.importOverwriteConfirm', { defaultValue: 'Replace' })}
        confirmVariant="primary"
        onConfirm={() => {
          setPendingImport(null);
          if (pendingImport) void submitSubtitleImport(pendingImport, segments);
        }}
      />
    </div>
  );
};

export default MediaStudyView;
