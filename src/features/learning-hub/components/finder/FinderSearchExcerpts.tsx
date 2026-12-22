import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from '@phosphor-icons/react';
import type { SearchLocation } from '@/dstu/searchLocations';
import { cn } from '@/lib/utils';

interface Props {
  locations: SearchLocation[];
  current: number;
  more: boolean;
  onSelect: (index: number) => void;
}

/** One row per excerpt, with page-specific snippets and no cover above the fold. */
export function FinderSearchExcerpts({ locations, current, more, onSelect }: Props) {
  const { t } = useTranslation('learningHub');
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selected.current?.scrollIntoView?.({ block: 'nearest' });
  }, [current, locations]);

  return (
    <div className="w-full space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
        <span>{t(locations[0]?.kind === 'pdf' ? 'finder.hitPages' : 'finder.hitNotes')}</span>
        <span className="tabular-nums" role="status">{current + 1} / {locations.length}{more ? '+' : ''}</span>
      </div>
      {locations.map((location, index) => {
        const active = current === index;
        const { snippet, query } = location;
        const at = location.kind === 'note' ? location.offset : snippet.toLowerCase().indexOf(query.toLowerCase());
        return (
          <button
            key={index}
            ref={active ? selected : undefined}
            type="button"
            data-location-index={index}
            aria-pressed={active}
            onClick={() => onSelect(index)}
            className={cn(
              'flex w-full items-baseline gap-3 rounded-lg border px-3 py-2.5 text-left text-sm leading-relaxed',
              'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
              active ? 'border-primary/35 bg-primary/5 focus-visible:border-transparent' : 'border-border/60 hover:bg-muted/60',
            )}
          >
            <span className={cn('shrink-0 font-medium tabular-nums text-foreground', location.kind === 'pdf' && 'min-w-[4em]')}>
              {location.kind === 'pdf' ? t('finder.pageLabel', { page: location.page }) : `#${index + 1}`}
            </span>
            <span className="min-w-0 flex-1 whitespace-normal text-foreground/90 [overflow-wrap:anywhere]">
              {snippet.slice(0, at)}
              <mark className="rounded-sm bg-amber-200 px-0.5 font-medium text-amber-950">{snippet.slice(at, at + query.length)}</mark>
              {snippet.slice(at + query.length)}
            </span>
            <Check size={15} weight="bold" aria-hidden className={active ? 'text-primary' : 'invisible'} />
          </button>
        );
      })}
      {more && <p className="text-caption text-muted-foreground">{t('finder.moreHits')}</p>}
    </div>
  );
}
