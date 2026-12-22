import React from 'react';
import { ArrowRight, ArrowUpRight, CaretDown, TerminalWindow, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import type { AuthorityMode, PermissionPreset } from '../../core/types/store';
import type { ContextRef } from '../../resources/types';
import type { AttachmentInjectModes, AttachmentMeta } from '../../core/types/common';
import { loadSelection } from '../../context/messageSelections';
import { resolveChatPreviewSource } from '@/utils/sourceWindowId';
import { dispatchContextRefPreview } from '../../utils/contextRefPreview';
import { getAttachmentDisplayNames } from './attachmentModeHelpers';
import { AttachmentInjectModeSelector } from './AttachmentInjectModeSelector';
import { openComposerAttachment } from './AttachmentPreviewChips';
import { ComposerResourceName } from './ComposerResourceName';
import { getMediaTypeForAttachment } from './injectModeUtils';
import type { PdfPageRefsState } from './usePdfPageRefs';

export interface StudyScopeChipProps {
  materials: ContextRef[];
  onRemoveSelection?: (id: string) => void;
  onRemovePage?: (page: number) => void;
  onRemoveAttachment?: (id: string) => void;
  onInjectModesChange?: (id: string, modes: AttachmentInjectModes) => void;
  pageRefs?: PdfPageRefsState | null;
  recipients: string[];
  route: 'model' | 'cli' | 'coordinator' | 'broadcast' | 'queued';
  authorityMode: AuthorityMode;
  permissionPreset: PermissionPreset;
  webSearchEnabled: boolean;
  ragEnabled: boolean;
  attachments: AttachmentMeta[];
}

/** Read only when expanded. Missing or out-of-date snapshots must not fall back to live document text. */
function MaterialPreview({ name, item, pageText, file, onRemove, onOpen, onInjectModesChange }: {
  name: string;
  item?: ContextRef;
  pageText?: string;
  file?: AttachmentMeta;
  onRemove?: () => void;
  onOpen?: () => void;
  onInjectModesChange?: StudyScopeChipProps['onInjectModesChange'];
}) {
  const { t } = useTranslation('chatV2');
  const [expanded, setExpanded] = React.useState(false);
  const [savedText, setSavedText] = React.useState<string | null>();
  const resourceId = item?.resourceId;
  const hash = item?.hash;
  const text = item ? savedText : pageText || t('studyScope.pageTextUnavailable');
  const media = file && getMediaTypeForAttachment(file);
  const image = file && (media === 'image' || file.type === 'image') && file.previewUrl;
  React.useEffect(() => {
    if (!expanded || !resourceId || hash === undefined) return;
    let active = true;
    void loadSelection({ resourceId, hash }).then((snapshot) => {
      if (active) setSavedText(snapshot?.text ?? null);
    });
    return () => { active = false; };
  }, [expanded, resourceId, hash]);
  return (
    <div className="relative min-w-0">
      <details className="group/material min-w-0" onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary aria-label={name} className="flex min-h-8 min-w-0 cursor-pointer list-none items-center gap-1.5 pr-10 text-foreground hover:text-primary [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [&::-webkit-details-marker]:hidden">
          <CaretDown size={12} className="shrink-0 -rotate-90 text-muted-foreground group-open/material:rotate-0" aria-hidden />
          {item && <span className="shrink-0 text-muted-foreground">{t('studyScope.excerpt')}</span>}
          <span className="min-w-0 truncate"><ComposerResourceName name={name} /></span>
        </summary>
        {expanded && (
          <div className="space-y-1.5 pb-2 text-muted-foreground">
            {file ? (
              <>
                <p>{file.name}</p>
                {image && <img src={image} alt={name} className="max-h-44 w-full rounded-md object-contain" />}
                {file.status === 'error' && <p role="status" className="text-destructive">{file.error || t('inputBar.chip.error')}</p>}
                {media && onInjectModesChange && file.status !== 'error' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span>{t('injectMode.label')}</span>
                    <AttachmentInjectModeSelector
                      attachment={file}
                      onInjectModesChange={onInjectModesChange}
                      disabled={file.status !== 'ready' && file.status !== 'processing'}
                    />
                  </div>
                )}
              </>
            ) : (
              <p className="whitespace-pre-wrap" aria-live="polite" aria-busy={text === undefined}>
                {text === undefined ? '…' : text ?? t('studyScope.previewFailed')}
              </p>
            )}
            {onOpen && (
              <DsButton size="sm" variant="ghost" className="max-w-full gap-1 !px-0 text-xs text-primary" onClick={onOpen}>
                <ArrowUpRight size={14} aria-hidden />
                <span className="min-w-0 truncate">{t('studyScope.openSource')}</span>
              </DsButton>
            )}
          </div>
        )}
      </details>
      {onRemove && (
        <DsButton size="icon" variant="ghost" iconOnly aria-label={t('common.removeNamed', { name })}
          className="absolute right-0 top-0 text-muted-foreground lg:h-8 lg:w-8" onClick={onRemove}>
          <X size={14} aria-hidden />
        </DsButton>
      )}
    </div>
  );
}

export function StudyScopeChip({
  materials, pageRefs, recipients, route, authorityMode, permissionPreset,
  webSearchEnabled, ragEnabled, attachments, onRemoveSelection, onRemovePage, onRemoveAttachment, onInjectModesChange,
}: StudyScopeChipProps) {
  const { t } = useTranslation('chatV2');
  const hasPages = Boolean(pageRefs?.pages.length);
  const [open, setOpen] = React.useState(false);
  const owner = React.useRef<HTMLDivElement>(null);
  const names = React.useMemo(() => getAttachmentDisplayNames(attachments, t), [attachments, t]);
  const count = materials.length + attachments.length + (pageRefs?.pages.length ?? 0);
  const preview = (ref: ContextRef) => {
    setOpen(false);
    dispatchContextRefPreview(ref, undefined, resolveChatPreviewSource(owner.current));
  };
  const external = route === 'cli';
  const showTools = route === 'model' || route === 'coordinator';
  const target = recipients.join(' · ') || t('studyScope.unresolved');
  const mode = route === 'model'
    ? t(`authority.modes.${authorityMode}`)
    : t(`studyScope.routes.${route}`);
  const title = t('studyScope.title');
  const Icon = external ? TerminalWindow : ArrowRight;
  return (
    <div ref={owner} className="flex min-w-0 max-w-[45%] shrink-0 [&>div]:min-w-0">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <DsButton
            variant="ghost"
            size="sm"
            data-testid="composer-study-scope"
            aria-haspopup="dialog"
            aria-label={`${title} · ${count} · ${target} · ${mode}`}
            className="min-w-0 !shrink gap-1 rounded-lg bg-primary/5 px-2 text-xs text-primary lg:h-7"
          >
            <span className="min-w-0 truncate [@container_(min-width:36rem)]:hidden">{route === 'model' ? title : mode}</span>
            <Icon size={14} className="hidden shrink-0 [@container_(min-width:36rem)]:inline" aria-hidden />
            <span className="hidden min-w-0 max-w-40 truncate [@container_(min-width:36rem)]:block">{target}</span>
            <span className="hidden shrink-0 text-muted-foreground [@container_(min-width:36rem)]:inline">· {mode}</span>
            <span aria-hidden className="tabular-nums">{count}</span>
            <CaretDown size={12} className="shrink-0" aria-hidden />
          </DsButton>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          fitToTriggerSide
          collisionPadding={16}
          aria-label={title}
          className="max-h-[min(65dvh,25rem,var(--popover-available-height,100dvh))] w-80 max-w-[calc(100vw-32px)] overflow-y-auto overscroll-contain p-3 text-xs leading-relaxed shadow-lg [overflow-wrap:anywhere]"
        >
          <h3 className="mb-2 text-sm font-semibold">{title}</h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2">
            <dt className="sr-only">{t('studyScope.source')}</dt>
            <dd className="col-span-full min-w-0 divide-y divide-border/40">
              {materials.map((ref) => ref.typeId === 'selection' ? (
                <MaterialPreview key={`${ref.resourceId}:${ref.hash}`} item={ref}
                  name={ref.displayName || t('selectionRef.fallbackName')}
                  onOpen={() => preview(ref)}
                  onRemove={onRemoveSelection && (() => onRemoveSelection(ref.resourceId))} />
              ) : (
                <div key={ref.resourceId} className="flex min-w-0 items-center gap-1">
                  <DsButton size="sm" variant="ghost" className="min-w-0 !shrink flex-1 !justify-start gap-1.5 !px-0 text-xs"
                    onClick={() => preview(ref)}>
                    <ArrowUpRight size={12} className="shrink-0" aria-hidden />
                    <ComposerResourceName name={ref.displayName || ref.typeId} />
                  </DsButton>
                  {onRemoveSelection && (
                    <DsButton size="icon" variant="ghost" iconOnly className="text-muted-foreground lg:h-8 lg:w-8"
                      aria-label={t('common.removeNamed', { name: ref.displayName || ref.typeId })}
                      onClick={() => onRemoveSelection(ref.resourceId)}><X size={14} aria-hidden /></DsButton>
                  )}
                </div>
              ))}
              {attachments.map((file, index) => (
                <MaterialPreview key={file.id} file={file} name={names[index]}
                  onRemove={onRemoveAttachment && (() => onRemoveAttachment(file.id))}
                  onInjectModesChange={onInjectModesChange}
                  onOpen={file.sourceId || file.resourceId ? () => {
                    setOpen(false);
                    openComposerAttachment(file, owner.current);
                  } : undefined} />
              ))}
              {hasPages && pageRefs && (
                <div>
                  <ComposerResourceName name={pageRefs.sourceName || 'PDF'} />
                  {pageRefs.pages.map(page => (
                    <MaterialPreview key={`${pageRefs.sourceId}:${page}`} name={t('pageRef.singlePage', { page })}
                      pageText={pageRefs.pageTexts?.get(page)}
                      onRemove={onRemovePage && (() => onRemovePage(page))} />
                  ))}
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
            {external && attachments.length > 0 && <p className="font-medium text-foreground">{t('studyScope.noFiles')}</p>}
            <p>{t(`studyScope.hints.${route}`)}</p>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
