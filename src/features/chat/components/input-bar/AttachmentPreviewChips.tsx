import { ComposerResourceName } from './ComposerResourceName';
import { getAttachmentDisplayNames, getAttachmentProgress, getDirectoryStage } from './attachmentModeHelpers';
import React, { memo, useState, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  CaretDown,
  File,
  FileCode,
  FileText,
  Folder,
  Image as ImageIcon,
  X,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { InlineImageViewer } from '../InlineImageViewer';
import { AttachmentInjectModeSelector } from './AttachmentInjectModeSelector';
import { usePdfProcessingStore } from '@/features/pdf/stores/pdfProcessingStore';
import { pdfProcessingIssueHint } from '@/utils/pdfProcessingIssue';
import type { AttachmentInjectModes, AttachmentMeta, PdfProcessingStatus } from '../../core/types/common';
import {
  TEXT_FILE_MAX_LENGTH,
  ATTACHMENT_TEXT_INJECT_EXTENSIONS,
} from '../../core/constants';
import {
  type MediaInjectMode,
  getMediaTypeForAttachment,
  getSelectedInjectModes,
  getEffectiveReadyModes,
} from './injectModeUtils';

interface AttachmentPreviewChipsProps {
  attachments: AttachmentMeta[];
  onRemove: (attachmentId: string) => void;
  onRetry?: (attachment: AttachmentMeta) => void;
  onInjectModesChange?: (attachmentId: string, modes: AttachmentInjectModes) => void;
  isMobile?: boolean;
  onToggleDetails?: () => void;
  disabled?: boolean;
  className?: string;
}

type ChipLifecycle = 'uploading' | 'processing' | 'partial' | 'ready' | 'error' | 'plain';

interface ChipStatusInfo {
  lifecycle: ChipLifecycle;
  unifiedPercent: number | null;
  mediaType: 'pdf' | 'image' | null;
  selectedModes: MediaInjectMode[];
  readyModes: MediaInjectMode[];
  missingModes: MediaInjectMode[];
  totalPages?: number;
}

function getFileExtension(fileName: string): string {
  const extension = fileName.split('.').pop()?.trim().toLowerCase();
  return extension && extension !== fileName.toLowerCase() ? extension : '';
}

function getAttachmentIcon(attachment: AttachmentMeta): React.ElementType {
  if (attachment.mimeType === 'inode/directory') return Folder;
  const extension = getFileExtension(attachment.name);
  if (isImageAttachment(attachment)) {
    return ImageIcon;
  }
  if (['html', 'htm', 'css', 'js', 'ts', 'tsx', 'json', 'xml'].includes(extension)) {
    return FileCode;
  }
  if (['txt', 'md', 'pdf', 'doc', 'docx'].includes(extension) || attachment.mimeType.startsWith('text/')) {
    return FileText;
  }
  return File;
}

function isImageAttachment(attachment: AttachmentMeta): boolean {
  return attachment.type === 'image' || getMediaTypeForAttachment(attachment) === 'image';
}

function willLikelyTruncate(attachment: AttachmentMeta): boolean {
  if (getMediaTypeForAttachment(attachment) !== null) return false;
  const ext = getFileExtension(attachment.name);
  if (!ATTACHMENT_TEXT_INJECT_EXTENSIONS.includes(ext)) return false;
  return (attachment.size ?? 0) > TEXT_FILE_MAX_LENGTH;
}

function computeChipStatus(
  attachment: AttachmentMeta,
  storeStatus: PdfProcessingStatus | undefined
): ChipStatusInfo {
  const mediaType = getMediaTypeForAttachment(attachment);
  const status = storeStatus || attachment.processingStatus;

  const selectedModes = mediaType ? getSelectedInjectModes(attachment, mediaType) : [];
  const readyModes = mediaType ? getEffectiveReadyModes(attachment, mediaType, status) : undefined;
  const readySet = new Set(readyModes ?? []);
  const missingModes = selectedModes.filter((mode) => !readySet.has(mode));
  const readyList = readyModes ?? [];
  const totalPages = mediaType === 'pdf'
    ? (status?.totalPages ?? attachment.processingStatus?.totalPages)
    : undefined;

  if (attachment.status === 'error') {
    return { lifecycle: 'error', unifiedPercent: null, mediaType, selectedModes, readyModes: readyList, missingModes, totalPages };
  }

  if (attachment.status === 'uploading' || attachment.status === 'pending' || attachment.status === 'processing') {
    const lifecycle = attachment.status === 'processing' ? 'processing' : 'uploading';
    const unifiedPercent = getAttachmentProgress(attachment, status, mediaType === 'pdf');
    return { lifecycle, unifiedPercent, mediaType, selectedModes, readyModes: readyList, missingModes, totalPages };
  }

  if (!mediaType) {
    return { lifecycle: 'plain', unifiedPercent: null, mediaType: null, selectedModes, readyModes: readyList, missingModes, totalPages };
  }

  return {
    lifecycle: missingModes.length > 0 || (mediaType === 'pdf'
      && (status?.stage === 'completed_with_issues' || status?.stage === 'error' || status?.stage === 'cancelled')) ? 'partial' : 'ready',
    unifiedPercent: null,
    mediaType,
    selectedModes,
    readyModes: readyList,
    missingModes,
    totalPages,
  };
}

const ChipProgressRing: React.FC<{ percent: number | null }> = ({ percent }) => {
  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const clamped = percent == null ? 25 : Math.min(100, Math.max(0, percent));
  const offset = circumference * (1 - clamped / 100);
  return (
    <svg
      viewBox="0 0 20 20"
      className={cn(
        'h-4 w-4 text-info',
        percent == null && 'animate-spin motion-reduce:animate-none'
      )}
      fill="none"
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r={radius} stroke="var(--button-utility-hover)" strokeWidth="2.5" />
      <circle
        cx="10"
        cy="10"
        r={radius}
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform="rotate(-90 10 10)"
        className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
      />
    </svg>
  );
};

export const AttachmentPreviewChips: React.FC<AttachmentPreviewChipsProps> = memo(({
  attachments,
  onRemove,
  onRetry,
  onInjectModesChange,
  isMobile = false,
  onToggleDetails,
  disabled = false,
  className,
}) => {
  const { t } = useTranslation(['analysis', 'chatV2', 'common', 'pdf', 'drag_drop']);
  const statusPrefix = React.useId();
  const displayNames = useMemo(() => getAttachmentDisplayNames(attachments, t), [attachments, t]);
  const [imageViewerOpen, setImageViewerOpen] = useState(false);
  const [currentImageIndex, setCurrentImageIndex] = useState(0);

  const pdfStatusMap = usePdfProcessingStore(state => state.statusMap);

  const modeLabelMap = useMemo<Record<MediaInjectMode, string>>(() => ({
    text: t('chatV2:injectMode.pdf.text'),
    ocr: t('chatV2:injectMode.image.ocr'),
    image: t('chatV2:injectMode.image.image'),
  }), [t]);

  const formatModeSummary = useCallback((modes: MediaInjectMode[]): string => {
    return modes.map((mode) => modeLabelMap[mode]).join(t('chatV2:injectMode.joiner'));
  }, [modeLabelMap, t]);

  const imageAttachments = useMemo(
    () => attachments.filter((a) => isImageAttachment(a) && a.previewUrl),
    [attachments]
  );

  const imageUrls = useMemo(
    () => imageAttachments.map((a) => a.previewUrl!),
    [imageAttachments]
  );

  const handleChipClick = useCallback((attachment: AttachmentMeta) => {
    const isNarrowMobile = isMobile
      || (typeof window !== 'undefined' && window.innerWidth <= 640);
    if (isNarrowMobile && onToggleDetails) {
      onToggleDetails();
      return;
    }

    if (isImageAttachment(attachment) && attachment.previewUrl) {
      const imgIdx = imageAttachments.findIndex((a) => a.id === attachment.id);
      setCurrentImageIndex(imgIdx >= 0 ? imgIdx : 0);
      setImageViewerOpen(true);
      return;
    }

    const sourceId = attachment.sourceId || attachment.resourceId;
    if (!sourceId) return;

    window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
      detail: {
        id: sourceId,
        type: 'file',
        title: attachment.name,
      },
    }));
  }, [imageAttachments, isMobile, onToggleDetails]);

  const handleCloseImageViewer = useCallback(() => {
    setImageViewerOpen(false);
  }, []);

  const handleNextImage = useCallback(() => {
    setCurrentImageIndex((prev) => (prev + 1) % imageUrls.length);
  }, [imageUrls.length]);

  const handlePrevImage = useCallback(() => {
    setCurrentImageIndex((prev) => (prev - 1 + imageUrls.length) % imageUrls.length);
  }, [imageUrls.length]);

  if (attachments.length === 0) {
    return null;
  }

  return (
    <>
      <CustomScrollArea
        role="list"
        aria-label={t('analysis:input_bar.attachments.title')}
        orientation="both"
        fullHeight={false}
        className={cn(
          'attachment-preview-chips [container-type:inline-size] max-h-[72px] w-full max-sm:max-h-[52px]',
          className
        )}
        viewportClassName={cn(
          'flex max-h-[72px] max-sm:max-h-[52px] flex-nowrap items-center gap-1.5 pr-1 md:flex-wrap md:content-start'
        )}
      >
        {attachments.map((attachment, index) => {
          const Icon = getAttachmentIcon(attachment);
          const showImagePreview = Boolean(
            attachment.previewUrl
            && isImageAttachment(attachment)
          );

          const storeStatus = attachment.sourceId ? pdfStatusMap.get(attachment.sourceId) : undefined;
          const normalizedStoreStatus = storeStatus
            ? ({
              ...storeStatus,
              stage: storeStatus.stage === 'pending' ? undefined : storeStatus.stage,
            } as PdfProcessingStatus)
            : undefined;
          const chipStatus = computeChipStatus(attachment, normalizedStoreStatus);
          const isBusy = chipStatus.lifecycle === 'uploading' || chipStatus.lifecycle === 'processing';
          const isError = chipStatus.lifecycle === 'error';
          const isPartial = chipStatus.lifecycle === 'partial';
          const truncationLikely = !isError && willLikelyTruncate(attachment);
          const modeSummary = chipStatus.selectedModes.length > 0
            ? formatModeSummary(chipStatus.selectedModes)
            : '';

          const displayName = displayNames[index];
          const progressStatus = normalizedStoreStatus ?? attachment.processingStatus;
          const cancelled = chipStatus.mediaType === 'pdf' && progressStatus?.stage === 'cancelled';
          const issue = chipStatus.mediaType === 'pdf' && !isBusy
            ? pdfProcessingIssueHint(t, progressStatus)
            : undefined;
          const isDirectory = attachment.mimeType === 'inode/directory';
          const statusId = isDirectory ? `${statusPrefix}-folder-${index}` : undefined;
          const directoryStage = isBusy ? getDirectoryStage(t, attachment) : '';
          const progress = chipStatus.unifiedPercent == null ? '' : ` ${chipStatus.unifiedPercent}%`;
          const statusTitle = issue ?? (isError
            ? (attachment.error || t('chatV2:inputBar.chip.error'))
            : chipStatus.lifecycle === 'uploading'
              ? directoryStage ? directoryStage + progress : t('chatV2:inputBar.attachmentsUploading')
              : chipStatus.lifecycle === 'processing'
                ? t('chatV2:inputBar.processingIndicator')
                : chipStatus.lifecycle === 'partial'
                  ? t('chatV2:inputBar.modesNotReady', { modes: formatModeSummary(chipStatus.missingModes) })
                  : chipStatus.lifecycle === 'ready'
                    ? t('chatV2:inputBar.chip.ready')
                    : displayName);

          return (
            <div
              key={attachment.id}
              role="listitem"
              aria-label={displayName}
              aria-describedby={statusId}
              className="group/attachment-chip ui-rise-in relative inline-flex min-w-0 shrink-0 items-center"
            >
              <div
                onClick={() => {
                  if (!disabled) handleChipClick(attachment);
                }}
                className={cn(
                  'attachment-preview-chip inline-flex h-7 w-max items-center justify-start gap-1.5 rounded-lg border bg-[color:var(--surface-panel-strong)] py-0 pl-1.5 pr-2.5 text-xs font-medium text-foreground shadow-sm transition-[background-color,border-color,box-shadow] duration-150 hover:bg-[color:var(--button-plain-hover-bg)] motion-reduce:transition-none [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] max-sm:min-h-11',
                  !disabled && '[@media(pointer:coarse)]:gap-1 [@media(pointer:coarse)]:pl-0 max-sm:gap-1 max-sm:pl-0',
                  isError
                    ? 'border-destructive/40 hover:border-destructive/60'
                    : 'border-[color:var(--input-shell-border)] hover:border-[color:var(--button-plain-border)]',
                  disabled && 'pointer-events-none opacity-60'
                )}
                title={
                  truncationLikely
                    ? t('chatV2:inputBar.chip.titleTruncated', {
                        name: displayName,
                        status: statusTitle,
                        truncation: t('chatV2:inputBar.chip.truncatedTitle'),
                      })
                    : t('chatV2:inputBar.chip.title', {
                        name: displayName,
                        status: statusTitle,
                      })
                }
              >
                <span
                  data-testid={`attachment-chip-icon-${attachment.id}`}
                  className={cn(
                    'relative inline-flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded border border-white/10 bg-[color:var(--surface-elevated)] text-muted-foreground',
                    !disabled && '[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:overflow-visible [@media(pointer:coarse)]:border-0 [@media(pointer:coarse)]:bg-transparent max-sm:h-11 max-sm:w-11 max-sm:min-h-11 max-sm:min-w-11 max-sm:overflow-visible max-sm:border-0 max-sm:bg-transparent'
                  )}
                >
                  <span
                    className={cn(
                      'absolute inset-0 flex items-center justify-center transition-opacity duration-150 group-hover/attachment-chip:opacity-0 motion-reduce:transition-none',
                      !disabled && '[@media(pointer:coarse)]:opacity-0 max-sm:opacity-0'
                    )}
                  >
                    {isBusy ? (
                      <ChipProgressRing percent={chipStatus.unifiedPercent} />
                    ) : showImagePreview ? (
                      <img
                        src={attachment.previewUrl}
                        alt=""
                        className="h-full w-full object-cover"
                        draggable={false}
                      />
                    ) : (
                      <Icon size={12} aria-hidden="true" />
                    )}
                  </span>
                  {!disabled && (
                    // eslint-disable-next-line ds-components/no-native-button -- 紧凑 chip 图标叠层删除按钮，需精确控制 16px/44px 命中盒
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onRemove(attachment.id);
                      }}
                      aria-label={t('chatV2:common.removeNamed', { name: displayName })}
                      title={t('chatV2:common.removeNamed', { name: displayName })}
                      className="absolute inset-0 flex items-center justify-center rounded bg-black/60 text-white opacity-0 transition-opacity duration-150 group-hover/attachment-chip:opacity-100 group-focus-within/attachment-chip:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:bg-transparent [@media(pointer:coarse)]:opacity-100 max-sm:min-h-11 max-sm:min-w-11 max-sm:bg-transparent max-sm:opacity-100"
                    >
                      <span className="inline-flex items-center justify-center rounded [@media(pointer:coarse)]:h-6 [@media(pointer:coarse)]:w-6 [@media(pointer:coarse)]:bg-black/60 max-sm:h-6 max-sm:w-6 max-sm:bg-black/60">
                        <X size={10} weight="bold" aria-hidden="true" />
                      </span>
                    </button>
                  )}
                </span>
                {/* eslint-disable-next-line ds-components/no-native-button -- chip 主交互内容按钮，与左侧删除按钮平级避免嵌套 button */}
                <button
                  type="button"
                  disabled={disabled}
                  aria-describedby={statusId}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleChipClick(attachment);
                  }}
                  className="inline-flex h-full min-w-0 items-center gap-1.5 rounded-lg bg-transparent p-0 text-left text-inherit outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer disabled:cursor-default"
                >
                  <ComposerResourceName name={displayName} className="min-w-0 max-w-[10rem] [@container_(max-width:380px)]:max-w-[6.5rem]" />
                  {issue && <span className="sr-only">{issue}</span>}
                  {typeof chipStatus.totalPages === 'number' && chipStatus.totalPages > 0 && (
                    <span className="rounded border border-[color:var(--input-shell-border)] bg-[color:var(--surface-panel-muted)] px-1.5 py-px text-2xs font-medium leading-none tabular-nums text-muted-foreground">
                      {t('chatV2:inputBar.chip.pages', { count: chipStatus.totalPages })}
                    </span>
                  )}
                  {truncationLikely && (
                    <span
                      className="whitespace-nowrap rounded border border-warning/40 bg-warning/10 px-1.5 py-px text-2xs font-medium leading-none text-warning"
                      title={t('chatV2:inputBar.chip.truncatedTitle')}
                    >
                      {t('chatV2:inputBar.chip.truncated')}
                    </span>
                  )}
                  {modeSummary && !isError && (!onInjectModesChange || disabled) && (
                    <span
                      className={cn(
                        'whitespace-nowrap text-2xs font-medium leading-none',
                        chipStatus.lifecycle === 'partial' ? 'text-warning' : 'text-muted-foreground'
                      )}
                      title={statusTitle}
                    >
                      {modeSummary}
                    </span>
                  )}
                  {isError && (
                    <span className="whitespace-nowrap text-2xs font-medium leading-none text-destructive">
                      {cancelled ? t('common:cancelled') : t('chatV2:inputBar.chip.error')}
                    </span>
                  )}
                  {!isError && chipStatus.selectedModes.length > 0 && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        chipStatus.lifecycle === 'ready' && 'bg-success',
                        chipStatus.lifecycle === 'partial' && 'bg-warning',
                        isBusy && 'bg-info animate-pulse motion-reduce:animate-none'
                      )}
                    />
                  )}
                </button>
                {isDirectory && (
                  <span
                    id={statusId}
                    role="status"
                    className={isError ? 'sr-only' : 'shrink-0 whitespace-nowrap text-2xs tabular-nums text-muted-foreground'}
                  >
                    {statusTitle}
                  </span>
                )}
              </div>
              {modeSummary && !isError && onInjectModesChange && !disabled && (
                <Popover>
                  <PopoverTrigger asChild>
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid={`attachment-chip-mode-${attachment.id}`}
                      aria-label={`${displayName} · ${t('chatV2:injectMode.label')}: ${modeSummary}`}
                      title={
                        isPartial || isBusy
                          ? `${t('chatV2:injectMode.label')}: ${modeSummary} · ${statusTitle}`
                          : `${t('chatV2:injectMode.label')}: ${modeSummary}`
                      }
                      className={cn(
                        'ml-1 h-7 gap-1 rounded-lg border px-2 text-xs font-medium shadow-sm [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
                        chipStatus.lifecycle === 'partial'
                          ? 'border-warning/40 bg-warning/10 text-warning hover:bg-warning/15'
                          : 'border-[color:var(--input-shell-border)] bg-[color:var(--surface-panel-strong)] text-muted-foreground hover:border-[color:var(--button-plain-border)] hover:text-foreground',
                      )}
                    >
                      <span className="whitespace-nowrap leading-none">{modeSummary}</span>
                      <CaretDown size={10} weight="bold" aria-hidden="true" />
                    </DsButton>
                  </PopoverTrigger>
                  <PopoverContent side="top" align="start" className="w-auto p-2.5">
                    <div className="flex flex-col gap-1.5">
                      <span className="text-2xs font-medium text-muted-foreground">
                        {t('chatV2:injectMode.label')}
                      </span>
                      <AttachmentInjectModeSelector
                        attachment={attachment}
                        onInjectModesChange={onInjectModesChange}
                        disabled={attachment.status !== 'ready' && chipStatus.lifecycle !== 'processing'}
                        processingStatus={normalizedStoreStatus}
                      />
                      {(isPartial || isBusy) && (
                        <div className="flex flex-col items-start gap-1">
                          <p
                            role="status"
                            data-testid={`attachment-chip-mode-status-${attachment.id}`}
                            className={cn(
                              'max-w-[16rem] text-2xs leading-snug',
                              isPartial ? 'text-warning' : 'text-info',
                            )}
                          >
                            {statusTitle}
                          </p>
                          {isPartial && chipStatus.missingModes.length > 0 && chipStatus.mediaType && chipStatus.readyModes.length > 0 && (
                            <DsButton
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid={`attachment-chip-use-ready-${attachment.id}`}
                              onClick={() => {
                                const mediaKey = chipStatus.mediaType;
                                if (!mediaKey) return;
                                onInjectModesChange(attachment.id, {
                                  ...(attachment.injectModes ?? {}),
                                  [mediaKey]: [...chipStatus.readyModes],
                                });
                              }}
                              className="h-6 px-1.5 text-2xs font-medium text-primary hover:bg-primary/10"
                            >
                              {t('chatV2:inputBar.useReadyModes', {
                                modes: formatModeSummary(chipStatus.readyModes),
                              })}
                            </DsButton>
                          )}
                        </div>
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
              )}
              {(isError || (isPartial && (chipStatus.mediaType !== 'pdf' || issue))) && onRetry && attachment.sourceId && !disabled && (
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onRetry(attachment);
                  }}
                  aria-label={cancelled
                    ? `${t('pdf:toolbar.resume_processing')} · ${displayName}`
                    : t('chatV2:common.retryNamed', { name: displayName })}
                  title={cancelled ? t('pdf:toolbar.resume_processing') : t('common:retry')}
                  className={cn(
                    'ml-1 h-6 w-6 shrink-0 rounded-lg border p-0 motion-reduce:transition-none',
                    coarseHitClassFor24,
                    isError
                      ? 'border-destructive/40 text-destructive hover:bg-destructive/10'
                      : 'border-warning/40 text-warning hover:bg-warning/10'
                  )}
                >
                  <ArrowClockwise size={12} weight="bold" aria-hidden="true" />
                </DsButton>
              )}
            </div>
          );
        })}
      </CustomScrollArea>

      {imageUrls.length > 0 && (
        <InlineImageViewer
          images={imageUrls}
          currentIndex={currentImageIndex}
          isOpen={imageViewerOpen}
          onClose={handleCloseImageViewer}
          onNext={handleNextImage}
          onPrev={handlePrevImage}
        />
      )}
    </>
  );
});

AttachmentPreviewChips.displayName = 'AttachmentPreviewChips';

export default AttachmentPreviewChips;
