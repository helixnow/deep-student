import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CaretDown, CaretLeft, CaretRight } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import type { OfficeClient, OfficeInfo } from './officeClient';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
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

// A menu needs real focusable items for AppMenu's keyboard navigation. Bound
// each group even when the native document exposes thousands of pages/sheets.
const GROUP_SIZE = 40;

function useSlideThumbnails(
  list: React.RefObject<HTMLDivElement>, client: OfficeClient | undefined,
  width: number, height: number, refresh: number | undefined, offset: number, count: number,
) {
  useEffect(() => {
    if (!client || !list.current || typeof IntersectionObserver === 'undefined') return;
    let disposed = false;
    const visible = new Set<HTMLImageElement>();
    const queue = new Set<HTMLImageElement>();
    const scale = 220 / Math.max(width, height);
    let painting = false;
    // Do not enqueue a whole rapidly scrolled list ahead of viewport paints,
    // editing or starting the slideshow on the shared native session.
    const paint = async () => {
      if (painting) return;
      painting = true;
      for (const image of queue) {
        queue.delete(image);
        if (disposed) break;
        const part = Number(image.dataset.slide);
        try {
          const frame = await client.render({ part, x: 0, y: 0, width, height },
            Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
          if (disposed || !visible.has(image)) continue;
          image.src = 'data:image/png;base64,' + frame.png;
          image.hidden = false;
          queue.delete(image);
        } catch {
          // A missing preview doesn't prevent a jump by slide number or title.
        }
      }
      painting = false;
    };
    const observer = new IntersectionObserver(entries => {
      if (disposed) return;
      for (const entry of entries) {
        const image = entry.target as HTMLImageElement;
        if (entry.isIntersecting) {
          if (!visible.has(image)) queue.add(image);
          visible.add(image);
        } else {
          visible.delete(image);
          queue.delete(image);
          image.hidden = true;
          image.removeAttribute('src');
        }
      }
      void paint();
    });
    list.current.querySelectorAll('img[data-slide]').forEach(image => observer.observe(image));
    return () => {
      disposed = true;
      observer.disconnect();
      queue.clear();
      visible.clear();
    };
  }, [client, width, height, count, refresh, offset, list]);
}

function PartRows({ client, info, count, current, onSelect, refresh, query, open }: MenuProps & {
  query: string; open: boolean;
}) {
  const { t } = useTranslation('learningHub');
  const list = useRef<HTMLDivElement>(null);
  const sheets = info.documentType === 'spreadsheet';
  const slides = info.documentType === 'presentation';
  const matches = useMemo(() => {
    if (!query) return null;
    const index = Number(query) - 1;
    const results = Number.isInteger(index) && index >= 0 && index < count ? [index] : [];
    if (sheets || slides) {
      info.parts.forEach(({ name }, i) => {
        if (i !== index && name.toLowerCase().includes(query)) results.push(i);
      });
    }
    return results;
  }, [query, count, info.parts, sheets, slides]);
  const length = matches?.length ?? count;
  const [offset, setOffset] = useState(() => query ? 0 : Math.floor(current / GROUP_SIZE) * GROUP_SIZE);
  const end = Math.min(length, offset + GROUP_SIZE);
  const focusTarget = useRef<'first' | 'last' | null>(null);
  useLayoutEffect(() => {
    if (!list.current) return;
    const target = focusTarget.current;
    if (target) {
      const rows = list.current.querySelectorAll<HTMLElement>('[data-office-index]');
      const row = rows[target === 'first' ? 0 : rows.length - 1];
      row?.focus({ preventScroll: true });
      row?.scrollIntoView?.({ block: target === 'first' ? 'start' : 'end' });
      focusTarget.current = null;
    } else {
      const row = list.current.querySelector(query ? '[data-office-index]' : '[aria-current]');
      row?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [offset, query, current]);
  useSlideThumbnails(list, slides && open ? client : undefined, info.width, info.height, refresh, offset, count);

  function range(direction: -1 | 1) {
    const from = offset + direction * GROUP_SIZE;
    if (from < 0 || from >= length) return null;
    return (
      <AppMenuItem onClick={event => {
        event.preventDefault();
        focusTarget.current = direction === 1 ? 'first' : 'last';
        setOffset(from);
      }}>
        {t('officeSlides.range', { from: from + 1, to: Math.min(length, from + GROUP_SIZE) })}
      </AppMenuItem>
    );
  }

  return (
    <div ref={list}>
      {range(-1)}
      {length === 0 && <p role="status" className="px-2 py-4 text-center text-sm text-muted-foreground">
        {t('officeSlides.noMatches')}
      </p>}
      {Array.from({ length: end - offset }, (_, i) => {
        const index = matches?.[offset + i] ?? offset + i;
        const name = info.parts[index]?.name;
        const label = sheets ? name || String(index + 1)
          : slides ? t('docPreview.pptxThumbnailItem', { index: index + 1 })
          : t('docPreview.pageIndicator', { current: index + 1, total: count });
        const title = slides && name ? label + ' · ' + name : label;
        return (
          <AppMenuItem key={index} title={title} aria-label={title} checked={index === current}
            data-office-index={index} onClick={() => onSelect(index)}>
            {slides ? (
              <span className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                {client && (
                  <span className="flex aspect-video w-24 max-w-[45%] shrink-0 items-center justify-center overflow-hidden rounded bg-muted">
                    <img hidden data-slide={index} alt="" className="h-full w-full object-contain" />
                  </span>
                )}
                <span className="line-clamp-2 min-w-0 whitespace-normal break-words">{name || label}</span>
              </span>
            ) : sheets ? <span className="whitespace-normal [overflow-wrap:anywhere]">{label}</span> : label}
          </AppMenuItem>
        );
      })}
      {range(1)}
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
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const split = sheets && splitFilenameForMiddleEllipsis(name);
  const searchLabel = t(sheets ? 'officeSlides.searchSheets' : slides ? 'officeSlides.searchSlides' : 'officeSlides.searchPages');

  return (
    <AppMenu mode="dropdown" className={sheets ? 'shrink-0 min-w-16 max-w-[clamp(6rem,35cqw,9rem)]' : 'min-w-0'}
      open={open} onOpenChange={value => {
        if (value) setSearch('');
        setOpen(value);
      }}>
      <AppMenuTrigger asChild>
        <DsButton variant="ghost" size="sm" title={title} aria-label={label}
          className={`min-w-0 max-w-full gap-1 !px-1.5 text-xs ${client ? '' : 'text-white/90 hover:bg-white/15 hover:text-white'}`}>
          {sheets ? (
            split ? (
              <span className="flex min-w-0">
                <span className="min-w-0 truncate">{split.head}</span>
                <span className="max-w-[65%] shrink-0 truncate">{split.tail}</span>
              </span>
            ) : <span className="truncate">{name}</span>
          ) : (
            <span className="tabular-nums" aria-live="polite">
              <span className="inline-block text-end" style={{ minWidth: String(count).length + 'ch' }}>{current + 1}</span>
              <span className={count > 99 ? 'hidden @[360px]:inline' : undefined}> / {count}</span>
            </span>
          )}
          <CaretDown size={12} className="shrink-0" aria-hidden />
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent align="center" collisionPadding={16} maxHeight={360}
        width={slides && client ? 272 : sheets || slides || count > GROUP_SIZE ? 240 : 164}
        showSearch={count > GROUP_SIZE} searchValue={search} onSearchChange={setSearch}
        searchPlaceholder={searchLabel}
        onKeyDown={event => {
          if (event.key !== 'Enter' || !query || !(event.target instanceof HTMLInputElement)
            || isComposingKeyEvent(event)) return;
          const first = event.currentTarget.querySelector<HTMLButtonElement>('[data-office-index]');
          if (!first) return;
          event.preventDefault();
          first.click();
        }}
        aria-label={slides ? t(client ? 'docPreview.pptxThumbnails' : 'previewToolbar.slideNavGroup') : label}>
        <PartRows key={query} {...props} query={query} open={open} />
      </AppMenuContent>
    </AppMenu>
  );
}

export function OfficeParts(props: PreviewProps) {
  const { info, current, onSelect } = props;
  const { t } = useTranslation('learningHub');
  const count = useMemo(() => info.documentType === 'text' ? officePages(info).length : info.parts.length, [info]);
  if (info.documentType === 'spreadsheet') return <OfficePartMenu {...props} count={count} />;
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
