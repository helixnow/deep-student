/**
 * 断点续播、观看时长与资料库回写。每次打开独立计时，暂停、隐藏、切换视图及
 * 卸载时结算。只读打开只校正时长，不能把其他播放器的进度改回起点。
 */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { MAX_WATCHED_DELTA_MS, MediaCommandError, mediaTranscriptApi } from './mediaTranscriptApi';
import type { MediaPlayerHandle, MediaPlayerStatus } from './mediaPlayerHandle';

export const PROGRESS_FLUSH_INTERVAL_MS = 15_000;
export const RESUME_EDGE_MARGIN_SEC = 5;
const WATCH_TICK_MS = 1000;
const WATCH_TICK_CAP_MS = 2000;
const FINISHED_TAIL_SEC = 3;

/** 纯函数：给定上次进度与时长，决定续播位置（秒）；不续播返回 null */
export function resolveResumePosition(
  lastPositionMs: number,
  durationSec: number,
  finished: boolean,
): number | null {
  if (finished) return null;
  const pos = lastPositionMs / 1000;
  if (!Number.isFinite(pos) || pos < RESUME_EDGE_MARGIN_SEC) return null;
  if (durationSec > 0 && pos > durationSec - RESUME_EDGE_MARGIN_SEC) return null;
  return pos;
}

export interface UseMediaProgressSyncOptions {
  resourceId: string;
  enabled: boolean;
  isActive?: boolean;
  handleRef: React.RefObject<MediaPlayerHandle | null>;
  /** 返回 true 表示外部（引用跳转）已接管首个位置，跳过续播 */
  hasExternalSeek: () => boolean;
  onProgressSettled?: () => void;
  onResumed?: (seconds: number) => void;
  onProgressError?: (operation: 'read' | 'write', seconds: number) => void;
}

// 同一资料在不同视图间共用写入顺序和明确未提交的增量，不共用播放位置。
// 最后一个播放器关闭且写入结束就释放，不跨应用会话保存。
interface ProgressWrites {
  players: number;
  pending?: Promise<void>;
  /** 暂停拖动按秒合并。另一个播放器开始读写前先结算，保持操作顺序。 */
  flushPaused?: () => void;
  rejected?: { owner: symbol; delta: number };
}
const writesByResource = new Map<string, ProgressWrites>();

export function useMediaProgressSync(options: UseMediaProgressSyncOptions) {
  const { resourceId, enabled, isActive = true } = options;
  const latest = useRef(options);
  const resumedFromRef = useRef<number | null>(null);
  const session = useRef<{
    onStatus: (status: MediaPlayerStatus) => void;
    manualSeek: () => void;
    leave: () => void;
  } | null>(null);
  useLayoutEffect(() => { latest.current = options; });

  // 在子播放器的首次状态 effect 之前准备好本次会话。迟到的读写只能访问旧会话。
  useLayoutEffect(() => {
    resumedFromRef.current = null;
    const settle = (pending?: Promise<void>) => {
      const { onProgressSettled } = latest.current;
      if (onProgressSettled) void Promise.resolve(pending).then(onProgressSettled);
    };
    if (!enabled) {
      // 外链播放器没有进度可取，退出时仍需让资料库刷新字幕等其他变化。
      return () => settle(writesByResource.get(resourceId)?.pending);
    }
    const owner = Symbol();
    const writes: ProgressWrites = writesByResource.get(resourceId) ?? { players: 0 };
    writes.players++;
    writesByResource.set(resourceId, writes);
    const release = () => {
      if (!writes.players && !writes.pending) writesByResource.delete(resourceId);
    };
    let closed = false;
    let status: MediaPlayerStatus | undefined;
    let element: HTMLMediaElement | null = null;
    let interacted = false;
    let pausedSeek = false;
    let manualPosition = false;
    let savedDuration: number | null | undefined;
    let submittedPosition: number | undefined;
    let writeError = false;
    let watched = 0;
    let visible = document.visibilityState !== 'hidden';
    let lastTick = Math.round(performance.now());

    // 按前一个状态结算区间，含播放/暂停和切后台时不足一秒的部分。倍速和拖动不改变墙钟。
    const tick = () => {
      const now = Math.round(performance.now());
      if (visible && status?.isReady && status.isPlaying && !status.isBuffering) {
        watched += Math.max(0, Math.min(now - lastTick, WATCH_TICK_CAP_MS));
      }
      lastTick = now;
    };

    const flush = () => {
      tick();
      if (writes.flushPaused === flush) writes.flushPaused = undefined;
      if (!status?.isReady) return writes.pending;
      const durationMs = status.duration > 0 ? Math.round(status.duration * 1000) : null;
      // 后台听课的 ended 捕获阶段就可能卸载播放器，此时最后一次 React 状态尚未提交。
      const currentTime = status.pendingSeek ?? (status.isPlaying && element && element.readyState >= HTMLMediaElement.HAVE_METADATA
        ? element.currentTime : status.currentTime);
      const positionMs = interacted ? Math.round(currentTime * 1000) : undefined;
      if (!interacted && (savedDuration === undefined || !durationMs || savedDuration === durationMs)) {
        return writes.pending;
      }
      // 对短片沿用宿主的 95% 标准，不能让最后三秒覆盖整条媒体。
      const finished = status.duration > 0
        && currentTime >= Math.max(status.duration - FINISHED_TAIL_SEC, status.duration * 0.95);
      const { onProgressError } = latest.current;
      const delta = watched;
      const requested = manualPosition;
      manualPosition = false;
      watched = 0;
      pausedSeek = false;

      const write = async () => {
        if (!requested && !delta && submittedPosition === positionMs && savedDuration === durationMs
          && writes.rejected?.owner !== owner) return;
        // 另一窗口已移动到新位置时，用新位置合并未提交的时长。旧窗口退出不再重发旧位置。
        let remaining = delta;
        if (positionMs !== undefined) {
          remaining += writes.rejected?.delta ?? 0;
          writes.rejected = undefined;
        }
        submittedPosition = positionMs;
        savedDuration = durationMs;
        do {
          const chunk = Math.min(remaining, MAX_WATCHED_DELTA_MS);
          try {
            await mediaTranscriptApi.setProgress(resourceId, positionMs === undefined
              ? { durationMs }
              : { positionMs, durationMs, watchedDeltaMs: chunk, finished });
            writeError = false;
          } catch (error) {
            // 仅明确回滚的增量可随下一次正常结算补报。断连可能只是回执丢失，不能重复累计。
            if (positionMs === undefined) return;
            const rolledBack = error instanceof MediaCommandError && error.code === 'database-failed';
            if (rolledBack || remaining > chunk) {
              writes.rejected = { owner, delta: rolledBack ? remaining : remaining - chunk };
            }
            if (!writeError) {
              writeError = true;
              onProgressError?.('write', positionMs / 1000);
            }
            return;
          }
          remaining -= chunk;
        } while (remaining > 0);
      };
      const pending = writes.pending ? writes.pending.then(write) : write();
      writes.pending = pending;
      void pending.then(() => {
        if (writes.pending !== pending) return;
        writes.pending = undefined;
        release();
      });
      return pending;
    };

    const tryResume = async () => {
      const source = element;
      const isCurrent = () => !closed && !interacted && element === source && status?.isReady;
      try {
        writes.flushPaused?.();
        // 等待过程中，另一个窗口仍可能追加一次暂停写入或拖动。读之前追到队尾。
        while (writes.pending) {
          await writes.pending;
          if (!isCurrent()) return;
          writes.flushPaused?.();
        }
        if (!isCurrent()) return;
        const progress = await mediaTranscriptApi.getProgress(resourceId);
        if (!isCurrent()) return;
        savedDuration = progress?.durationMs ?? null;
        if (!progress || latest.current.hasExternalSeek()) return;
        const handle = latest.current.handleRef.current;
        const el = handle?.getElement();
        if (!status?.isReady || !handle || !el || el !== source || el.currentTime > 1) return;
        const target = resolveResumePosition(progress.lastPositionMs, status.duration, progress.finished);
        if (target === null) return;
        handle.seekTo(target);
        resumedFromRef.current = target;
        latest.current.onResumed?.(target);
      } catch {
        if (isCurrent() && !latest.current.hasExternalSeek()) latest.current.onProgressError?.('read', 0);
      }
    };

    const interact = (playing: boolean) => {
      if (writes.flushPaused && writes.flushPaused !== flush) writes.flushPaused();
      interacted = true;
      pausedSeek = !playing;
      writes.flushPaused = pausedSeek ? flush : undefined;
    };
    const manualSeek = () => {
      // Home 或拖回起点可能没有 timeupdate，仍应取消尚未返回的续播读取。
      if (!status?.isReady) return;
      // 另一窗可能已经保存了别的位置，此次主动选回原点也必须写入一次。
      manualPosition = true;
      interact(status.isPlaying);
    };
    const onStatus = (next: MediaPlayerStatus) => {
      tick();
      const prev = status;
      if (prev?.isReady && !next.isReady) flush();
      status = next;
      if (!next.isReady) {
        element = null;
        return;
      }
      element = latest.current.handleRef.current?.getElement() ?? null;
      const restoring = !interacted && resumedFromRef.current !== null
        && Math.round(next.currentTime * 1000) === Math.round(resumedFromRef.current * 1000);
      const moved = !restoring && next.currentTime !== (prev?.currentTime ?? 0);
      if (next.isPlaying || moved || next.pendingSeek !== undefined) interact(next.isPlaying);
      if (!prev?.isReady && !interacted && resumedFromRef.current === null) void tryResume();
      if (prev?.isPlaying && !next.isPlaying) flush();
    };
    const leave = () => settle(flush());
    session.current = { onStatus, manualSeek, leave };
    const timer = window.setInterval(() => {
      tick();
      if (pausedSeek || watched >= PROGRESS_FLUSH_INTERVAL_MS) flush();
    }, WATCH_TICK_MS);
    const hide = () => {
      flush();
      visible = false;
    };
    const show = () => {
      tick();
      visible = document.visibilityState !== 'hidden';
    };
    const onVisibility = () => document.visibilityState === 'hidden' ? hide() : show();
    const unsubscribe = registerEventEntries([
      { target: 'document', type: 'visibilitychange', listener: onVisibility },
      { target: 'window', type: 'pagehide', listener: hide },
      { target: 'window', type: 'pageshow', listener: show },
    ]);
    return () => {
      closed = true;
      session.current = null;
      window.clearInterval(timer);
      unsubscribe();
      leave();
      writes.players--;
      release();
    };
  }, [resourceId, enabled]);

  // 后台听课会在返回资料库时保留播放器，不一定触发卸载。
  useEffect(() => {
    if (!isActive) session.current?.leave();
  }, [isActive]);

  const onStatus = useCallback((status: MediaPlayerStatus) => session.current?.onStatus(status), []);
  const onManualSeek = useCallback(() => session.current?.manualSeek(), []);
  return { onStatus, onManualSeek, resumedFromRef };
}
