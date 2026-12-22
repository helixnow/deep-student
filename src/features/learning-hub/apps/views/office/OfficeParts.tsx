import React, { useEffect, useRef } from 'react';
import { CaretDown, CaretLeft, CaretRight } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import type { OfficeClient, OfficeInfo } from './officeClient';
import { officePages } from './officeViewportGeometry';

interface PartsProps {
  info: OfficeInfo;
  current: number;
  onSelect: (part: number) => void;
}

interface PreviewProps extends PartsProps {
  client: OfficeClient;
  refresh: number;
}

// The native slideshow owns the renderer while running. Its menu can jump to a
// named slide but must never attempt a second, background document paint.
type MenuProps = PartsProps & { client?: OfficeClient; refresh?: number; count: number };

function PartRows({ client, info, count, current, onSelect, refresh }: MenuProps) {
  const { t } = useTranslation('learningHub');
  const list = useRef<HTMLDivElement>(null);
  const sheets = info.documentType === 'spreadsheet';
  const slides = info.documentType === 'presentation';
  const { width, height } = info;

  useEffect(() => {
    list.current?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest' });
  }, [current]);

  useEffect(() => {
    if (!slides || !client || !list.current || typeof IntersectionObserver === 'undefined') return;
    let disposed = false;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || disposed) continue;
        const image = entry.target as HTMLImageElement;
        observer.unobserve(image);
        const part = Number(image.dataset.slide);
        const scale = 220 / Math.max(width, height);
        void client.render({ part, x: 0, y: 0, width, height },
          Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
          .then(frame => {
            if (disposed) return;
            image.src = 'data:image/png;base64,' + frame.png;
            image.hidden = false;
          })
          .catch(() => { /* Keep the slide number and title available for navigation. */ });
      }
    });
    list.current.querySelectorAll('img[data-slide]').forEach(image => observer.observe(image));
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [client, slides, width, height, count, refresh]);

  return (
    <div ref={list}>
      {Array.from({ length: count }, (_, index) => {
        const name = info.parts[index]?.name;
        const label = sheets ? name || String(index + 1)
          : slides ? t('docPreview.pptxThumbnailItem', { index: index + 1 })
          : t('docPreview.pageIndicator', { current: index + 1, total: count });
        const title = slides && name ? label + ' · ' + name : label;
        return (
          <AppMenuItem key={index} title={title} aria-label={title} checked={index === current}
            onClick={() => onSelect(index)}>
            {slides ? (
              <span className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                {client && (
                  <span className="flex aspect-video w-24 shrink-0 items-center justify-center overflow-hidden rounded bg-muted">
                    <img hidden data-slide={index} alt="" className="h-full w-full object-contain" />
                  </span>
                )}
                <span className="truncate">{name || label}</span>
              </span>
            ) : label}
          </AppMenuItem>
        );
      })}
    </div>
  );
}

export function OfficePartMenu(props: MenuProps) {
  const { info, current, count, client } = props;
  const { t } = useTranslation('learningHub');
  const sheets = info.documentType === 'spreadsheet';
  const slides = info.documentType === 'presentation';
  const name = info.parts[current]?.name || String(current + 1);
  const label = sheets ? t('officePreview.sheetTabs') + ' · ' + name
    : t(slides ? 'docPreview.slideNav' : 'docPreview.pageIndicator', { current: current + 1, total: count });
  const title = slides && client ? t('previewToolbar.toggleThumbnails') : label;

  return (
    <AppMenu mode="dropdown" className="min-w-0">
      <AppMenuTrigger asChild>
        <DsButton variant="ghost" size="sm" title={title} aria-label={label}
          className={`min-w-0 max-w-full gap-1 !px-1.5 text-xs ${client ? '' : 'text-white/90 hover:bg-white/15 hover:text-white'}`}>
          {sheets ? (
            <span className="max-w-[8rem] truncate">{name}</span>
          ) : (
            <span className="tabular-nums" aria-live="polite" style={{ minWidth: (String(count).length * 2 + 2) + 'ch' }}>
              {current + 1} / {count}
            </span>
          )}
          <CaretDown size={12} className="shrink-0" aria-hidden />
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent align="center" collisionPadding={16} maxHeight={360}
        width={slides && client ? 272 : sheets || slides ? 220 : 164}
        aria-label={slides ? t(client ? 'docPreview.pptxThumbnails' : 'previewToolbar.slideNavGroup') : label}>
        <PartRows {...props} />
      </AppMenuContent>
    </AppMenu>
  );
}

export function OfficeParts(props: PreviewProps) {
  const { info, current, onSelect } = props;
  const { t } = useTranslation('learningHub');
  if (info.documentType === 'spreadsheet') return <OfficePartMenu {...props} count={info.parts.length} />;
  const count = info.documentType === 'text' ? officePages(info).length : info.parts.length;
  const previous = t(info.documentType === 'text' ? 'officeSlides.previousPage' : 'previewToolbar.prevSlide');
  const next = t(info.documentType === 'text' ? 'officeSlides.nextPage' : 'previewToolbar.nextSlide');
  return (
    <div className="inline-flex shrink-0 items-center">
      <DsButton variant="ghost" size="icon" title={previous} aria-label={previous}
        disabled={current === 0} onClick={() => onSelect(current - 1)}>
        <CaretLeft size={16} />
      </DsButton>
      <OfficePartMenu {...props} count={count} />
      <DsButton variant="ghost" size="icon" title={next} aria-label={next}
        disabled={current + 1 >= count} onClick={() => onSelect(current + 1)}>
        <CaretRight size={16} />
      </DsButton>
    </div>
  );
}
