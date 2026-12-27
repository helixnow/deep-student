import { useEffect, useState } from 'react';
import { CircleNotch } from '@phosphor-icons/react';
import type { AttachImportProgress } from './importActions';
import type { SidebarT } from './sidebarConstants';

function SaveWaitTime({ t }: { t: SidebarT }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = window.setInterval(() => {
      const elapsed = Math.floor((performance.now() - start) / 1000);
      if (elapsed >= 10) setSeconds(elapsed);
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);
  return seconds > 0 ? <span>{t('finder.dragDrop.importWaitTime', { seconds })}</span> : null;
}

export function AttachImportProgressBanner({
  t,
  attachImportProgress: { done, total, phase },
}: {
  t: SidebarT;
  attachImportProgress: NonNullable<AttachImportProgress>;
}) {
  const item = { item: done + 1, total };
  const label = phase?.kind === 'transfer'
    ? t('finder.dragDrop.importTransfer', item)
    : phase?.kind === 'saving'
      ? t('finder.dragDrop.importSaving', item)
      : t('finder.dragDrop.importing', { done, total });
  const percent = phase?.kind === 'transfer' ? phase.percent
    : phase ? undefined : Math.floor(done / Math.max(1, total) * 100);

  return (
    <div
      data-wb-blur-surface
      className={`pointer-events-none absolute left-1/2 z-50 flex ${phase ? '@container w-[19rem]' : 'w-max'} max-w-[calc(100%_-_1rem)] -translate-x-1/2 items-center gap-2.5 rounded-lg border bg-background/95 px-3.5 py-2 text-sm tabular-nums text-foreground shadow-card-lg backdrop-blur-lg`}
      style={{
        bottom: 'calc(3rem + var(--mobile-safe-area-bottom, env(safe-area-inset-bottom, 0px)))',
      }}
    >
      <CircleNotch aria-hidden="true" className="w-3.5 h-3.5 motion-safe:animate-spin text-primary shrink-0" />
      <span role="status" aria-live="polite" aria-atomic="true" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {label}
      </span>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={percent}
        className="flex min-w-0 items-center gap-2"
      >
        {phase?.kind === 'saving' ? <SaveWaitTime key={done} t={t} /> : (
          <>
            {phase && <span>{percent}%</span>}
            <div className={`${phase ? 'hidden w-14 @[14rem]:block' : 'w-24'} min-w-6 h-1 rounded-full bg-muted overflow-hidden`}>
              <div
                className="h-full bg-primary motion-safe:transition-[width] duration-200"
                style={{ width: `${percent}%` }}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
