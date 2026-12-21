/**
 * 视频播放中保持屏幕常亮（Screen Wake Lock API）。不支持的 WebView 静默跳过；
 * 切后台时系统会自动释放，回到前台且仍在播放时重新申请。
 */
import { useEffect } from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';

interface WakeLockSentinelLike {
  released: boolean;
  release: () => Promise<void>;
}

type NavigatorWithWakeLock = Navigator & {
  wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
};

export function useScreenWakeLock(active: boolean): void {
  useEffect(() => {
    const wakeLock = typeof navigator === 'undefined' ? undefined : (navigator as NavigatorWithWakeLock).wakeLock;
    if (!active || !wakeLock) return;
    let closed = false;
    let pending = false;
    let sentinel: WakeLockSentinelLike | null = null;
    const acquire = () => {
      if (pending || (sentinel && !sentinel.released) || document.visibilityState !== 'visible') return;
      pending = true;
      void wakeLock.request('screen').then((next) => {
        if (closed || document.visibilityState !== 'visible') return next.release();
        sentinel = next;
      }).catch(() => undefined).finally(() => { pending = false; });
    };
    acquire();
    const unsubscribe = registerEventEntries([
      { target: 'document', type: 'visibilitychange', listener: acquire },
    ]);
    return () => {
      closed = true;
      unsubscribe();
      if (sentinel && !sentinel.released) void sentinel.release().catch(() => undefined);
    };
  }, [active]);
}
