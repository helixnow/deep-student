import React from 'react';
import { ArrowRight, CaretDown, TerminalWindow } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import type { AuthorityMode, PermissionPreset } from '../../core/types/store';
import type { ContextRef } from '../../resources/types';
import type { PdfPageRefsState } from './usePdfPageRefs';
import { formatPageRanges } from './PageRefChips';

interface StudyScopeChipProps {
  selections: ContextRef[];
  pageRefs?: PdfPageRefsState | null;
  recipients: string[];
  route: 'model' | 'cli' | 'coordinator' | 'broadcast' | 'queued';
  authorityMode: AuthorityMode;
  permissionPreset: PermissionPreset;
  webSearchEnabled: boolean;
  ragEnabled: boolean;
  hasAttachments: boolean;
}

export function StudyScopeChip({
  selections, pageRefs, recipients, route, authorityMode, permissionPreset,
  webSearchEnabled, ragEnabled, hasAttachments,
}: StudyScopeChipProps) {
  const { t } = useTranslation('chatV2');
  const hasPages = Boolean(pageRefs?.pages.length);
  const external = route === 'cli';
  const showTools = route === 'model' || route === 'coordinator';
  const target = recipients.join(' · ') || t('studyScope.unresolved');
  const mode = route === 'model'
    ? t(`authority.modes.${authorityMode}`)
    : t(`studyScope.routes.${route}`);
  const title = t('studyScope.title');
  const Icon = external ? TerminalWindow : ArrowRight;
  return (
    <div className="flex min-w-0 max-w-full shrink-0 sm:shrink [&>div]:min-w-0">
      <Popover>
        <PopoverTrigger asChild>
          <DsButton
            variant="ghost"
            size="sm"
            data-testid="composer-study-scope"
            aria-haspopup="dialog"
            aria-label={`${title} · ${target} · ${mode}`}
            className="min-w-0 !shrink gap-1 rounded-lg bg-primary/5 px-2 text-xs text-primary lg:h-7"
          >
            <span className="sm:hidden">{route === 'model' ? title : mode}</span>
            <Icon size={14} className="hidden shrink-0 sm:inline" aria-hidden />
            <span className="hidden min-w-0 max-w-40 truncate sm:block">{target}</span>
            <span className="hidden shrink-0 text-muted-foreground sm:inline">· {mode}</span>
            <CaretDown size={12} className="shrink-0" aria-hidden />
          </DsButton>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          aria-label={title}
          className="max-h-[min(65dvh,25rem)] w-80 max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain p-3 text-xs leading-relaxed shadow-lg [overflow-wrap:anywhere]"
        >
          <h3 className="mb-2 text-sm font-semibold">{title}</h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2">
            <dt className="text-muted-foreground">{t('studyScope.source')}</dt>
            <dd>
              {selections.map((ref) => (
                <div key={ref.resourceId}>{t('studyScope.excerpt')} · {ref.displayName || t('selectionRef.fallbackName')}</div>
              ))}
              {hasPages && pageRefs && (
                <div>
                  {pageRefs.sourceName || 'PDF'} · {formatPageRanges(pageRefs.pages, t)}
                  <p className="text-muted-foreground">{t('studyScope.pageText')}</p>
                </div>
              )}
            </dd>
            <dt className="text-muted-foreground">{t('studyScope.target')}</dt>
            <dd>{target}</dd>
            {showTools && (
              <>
                <dt className="text-muted-foreground">{t('studyScope.tools')}</dt>
                <dd>
                  <p>{t(`authority.modes.${authorityMode}`)} · {authorityMode === 'craft'
                    ? t(`authority.permissionPreset.shortHints.${permissionPreset}`)
                    : t(`studyScope.${authorityMode}`)}</p>
                  <p>{t(webSearchEnabled ? 'studyScope.webOn' : 'studyScope.webOff')}
                    {' · '}{t(ragEnabled ? 'studyScope.ragOn' : 'studyScope.ragOff')}</p>
                </dd>
              </>
            )}
          </dl>
          <div className="mt-2 space-y-1 border-t border-border/50 pt-2 text-muted-foreground">
            {external && hasAttachments && <p className="font-medium text-foreground">{t('studyScope.noFiles')}</p>}
            <p>{t(`studyScope.hints.${route}`)}</p>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
