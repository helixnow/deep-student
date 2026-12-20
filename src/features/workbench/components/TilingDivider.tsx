import React from 'react';
import { useTranslation } from 'react-i18next';
import { AppWindow } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { useWindowStore } from '../core/windowStore';
import { appRegistry } from '../core/appRegistry';
import { recomputeLifecycles } from '../core/scheduler';
import type { Size } from '../core/types';
import {
  clampTilingRatioForPair,
  computeTiledFrame,
  getTilingRatioBounds,
  tilingPairKey,
} from '../core/tiling';
import { useTilingDivider } from './window-shell/useTilingDivider';
import { getWorkbenchDesktopOffset } from './window-shell/workbenchPointerAdapter';

const FALLBACK_MIN_SIZE: Size = { w: 320, h: 240 };

export const TilingDivider: React.FC<{ leftId: string; rightId: string; margin: number }> = ({
  leftId,
  rightId,
  margin,
}) => {
  const { t } = useTranslation('workbench');
  const divider = useTilingDivider(leftId, rightId, {
    margin,
    // ANTI-REGRESSION：与窗口拖拽共用缓存快照，禁止在此 getBoundingClientRect。
    getDesktopOffset: getWorkbenchDesktopOffset,
  });
  const desktopSize = useWindowStore((s) => s.desktopSize);
  const leftWin = useWindowStore((s) => s.windows[leftId]);
  const rightWin = useWindowStore((s) => s.windows[rightId]);
  const pairMaxZ = Math.max(leftWin?.zIndex ?? 10, rightWin?.zIndex ?? 10);
  const leftMinSize = leftWin
    ? (appRegistry.get(leftWin.typeId)?.minSize ?? FALLBACK_MIN_SIZE)
    : undefined;
  const rightMinSize = rightWin
    ? (appRegistry.get(rightWin.typeId)?.minSize ?? FALLBACK_MIN_SIZE)
    : undefined;
  const leftFrame = computeTiledFrame('tiled-left', {
    desktopSize,
    margin,
    ratio: divider.ratio,
    minSize: leftMinSize,
    peerMinSize: rightMinSize,
  });
  const pairMinZ = Math.min(leftWin?.zIndex ?? 10, rightWin?.zIndex ?? 10);
  // 仅一侧被提到浮窗之上时，中缝仍在浮窗之后。露出的部分由浏览器正常命中。
  const dividerZ = useWindowStore((s) => {
    if (!leftFrame) return null;
    const x = leftFrame.x + leftFrame.w + margin / 2;
    let z = pairMaxZ;
    for (const w of Object.values(s.windows)) {
      if (w.minimized || w.id === leftId || w.id === rightId || w.zIndex <= pairMinZ) continue;
      if (w.displayMode === 'maximized') return null;
      const frame = w.frame;
      if (frame.x >= x + 4 || frame.x + frame.w <= x - 4) continue;
      if (frame.y >= desktopSize.h || frame.y + frame.h <= 0) continue;
      if (frame.x <= x - 4 && frame.x + frame.w >= x + 4 &&
          frame.y <= 0 && frame.y + frame.h >= desktopSize.h) return null;
      if (w.zIndex < pairMaxZ) z = pairMinZ;
    }
    return z;
  });
  const occluded = dividerZ === null;
  // The restore target lives at the midpoint. A floating window can cover it
  // without hiding the exposed ends of the draggable separator.
  const restoreOccluded = useWindowStore((s) => {
    if (dividerZ === null || !leftFrame) return true;
    const x = leftFrame.x + leftFrame.w + margin / 2;
    const y = desktopSize.h / 2;
    return Object.values(s.windows).some((w) => {
      if (w.minimized || w.id === leftId || w.id === rightId || w.zIndex <= dividerZ) return false;
      const frame = w.frame;
      return x >= frame.x && x < frame.x + frame.w && y >= frame.y && y < frame.y + frame.h;
    });
  });
  if (!leftFrame) return null;
  const availW = Math.max(0, desktopSize.w - Math.max(0, margin) * 3);
  const centerX = leftFrame.x + leftFrame.w + margin / 2;
  const valueNow = availW > 0
    ? Math.round((leftFrame.w / availW) * 100)
    : Math.round(divider.ratio * 100);
  const ratioBounds = getTilingRatioBounds(
    desktopSize.w,
    margin,
    leftMinSize,
    rightMinSize,
  );
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      e.stopPropagation();
      const delta = e.key === 'ArrowRight' ? 0.08 : -0.08;
      const store = useWindowStore.getState();
      const pairKey = tilingPairKey(leftId, rightId);
      const ratioKey =
        store.tilingRatios[pairKey] !== undefined
          ? pairKey
          : store.tilingRatios.v !== undefined
            ? 'v'
            : pairKey;
      const baseRatio = clampTilingRatioForPair(
        divider.ratio,
        store.desktopSize.w,
        margin,
        leftMinSize,
        rightMinSize,
      );
      store.setTilingRatio(
        ratioKey,
        clampTilingRatioForPair(
          baseRatio + delta,
          store.desktopSize.w,
          margin,
          leftMinSize,
          rightMinSize,
        ),
      );
      return;
    }
    divider.onKeyDown(e);
  };
  const handleRestoreFloating = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const store = useWindowStore.getState();
    if (store.windows[leftId] && store.windows[leftId].displayMode !== 'floating') {
      store.setDisplayMode(leftId, 'floating');
    }
    if (store.windows[rightId] && store.windows[rightId].displayMode !== 'floating') {
      store.setDisplayMode(rightId, 'floating');
    }
    recomputeLifecycles();
  };
  return (
    <div
      data-wb-tiling-divider
      data-split-ratio={valueNow}
      className="flex flex-col items-center justify-center"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('a11y.tilingDivider')}
      aria-valuemin={Math.round(ratioBounds.min * 100)}
      aria-valuemax={Math.round(ratioBounds.max * 100)}
      aria-valuenow={valueNow}
      aria-hidden={occluded || undefined}
      tabIndex={occluded ? -1 : 0}
      onPointerDown={occluded ? undefined : divider.onPointerDown}
      onKeyDown={occluded ? undefined : handleKeyDown}
      style={{
        position: 'absolute',
        left: centerX - 4,
        top: 0,
        bottom: 0,
        width: 8,
        cursor: 'col-resize',
        zIndex: dividerZ ?? pairMaxZ,
        touchAction: 'none',
        pointerEvents: occluded ? 'none' : 'auto',
      }}
    >
      <div
        aria-hidden="true"
        data-testid="wb-tiling-split-indicator"
        className="pointer-events-none absolute bottom-[calc(50%+1.125rem)] z-10 flex flex-col items-center gap-1"
      >
        <span className="h-7 w-1 rounded-full bg-border/80 shadow-xs transition-colors" />
        <span className="rounded bg-background/85 px-1 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground shadow-xs backdrop-blur-xs">
          {`${valueNow}%`}
        </span>
      </div>
      <DsButton
        type="button"
        variant="ghost"
        size="icon"
        iconOnly
        data-testid="wb-tiling-restore-button"
        tabIndex={restoreOccluded ? -1 : 0}
        aria-hidden={restoreOccluded || undefined}
        aria-label={t('a11y.restoreFloating')}
        title={t('a11y.restoreFloating')}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        disabled={restoreOccluded}
        onClick={handleRestoreFloating}
        className="relative z-10 !h-6 !w-6 !p-0 rounded-full border border-border/60 bg-background/90 text-xs text-muted-foreground shadow-sm backdrop-blur-xs transition-colors hover:bg-accent hover:text-foreground"
        style={{ pointerEvents: restoreOccluded ? 'none' : 'auto' }}
      >
        <AppWindow size={13} aria-hidden="true" />
      </DsButton>
    </div>
  );
};
