/**
 * 音视频库列表行：16:9 缩略图（B 站封面 / 类型图标，底边是观看进度）· 名称 · 时长 / 最近观看 ·
 * 转写状态徽章 · ⋯ 菜单。进度条画在缩略图里，各行高度一致。
 * 触屏：轻触打开，长按显示行菜单，可从菜单直接选择当前条目。
 * 多选模式：行首显示勾选框，点整行切换勾选（不进入学习页），隐藏 ⋯ 菜单。
 */
import React, { memo, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Check,
  CheckCircle,
  CheckSquare,
  CircleNotch,
  DotsThree,
  FileArrowDown,
  FileArrowUp,
  FilmStrip,
  FolderOpen,
  MusicNotes,
  PencilSimple,
  Television,
  Trash,
} from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { useLongPress } from '@/hooks/mobile/useLongPress';
import type { TranscriptExportFormat } from '@/features/learning-hub/apps/views/media/mediaTranscriptApi';
import { stripBilibiliExtension } from '@/features/learning-hub/apps/views/media/bilibiliLinkApi';
import type { MediaLibraryItem } from '../api';
import {
  formatDuration,
  formatRelativeTime,
  transcriptChip,
  watchRatio,
  type StatusChipTone,
} from '../libraryModel';
import { useBreakpoint } from '@/hooks/useBreakpoint';

export type MediaRowAction =
  | { type: 'rename' }
  | { type: 'importSubtitle' }
  | { type: 'bilibiliSubtitle' }
  | { type: 'exportSubtitle'; format: TranscriptExportFormat }
  | { type: 'reveal' }
  | { type: 'delete' };

const CHIP_TONE_CLASS: Record<StatusChipTone, string> = {
  // utility 底在暗色下近乎透明，「未转写」读起来像裸文字；与其它状态同为实底胶囊
  neutral: 'study-shell-badge--muted',
  primary: 'study-shell-badge--primary',
  success: 'study-shell-badge--success',
  warning: 'study-shell-badge--warning',
  danger: 'study-shell-badge--danger',
};

export interface MediaStatusChipProps {
  item: MediaLibraryItem;
  className?: string;
}

export const MediaStatusChip: React.FC<MediaStatusChipProps> = ({ item, className }) => {
  const { t } = useTranslation(['mediaStudio']);
  const chip = transcriptChip(item);
  const label =
    chip.key === 'running' && chip.total
      ? t('mediaStudio:status.runningCount', { completed: chip.completed ?? 0, total: chip.total })
      : t(`mediaStudio:status.${chip.key}`);
  return (
    <span
      className={cn('study-shell-badge study-shell-badge--borderless shrink-0', CHIP_TONE_CLASS[chip.tone], className)}
      data-transcript-chip={chip.key}
    >
      {chip.busy ? (
        <CircleNotch size={11} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
      ) : null}
      {label}
    </span>
  );
};

interface MediaThumbProps {
  item: MediaLibraryItem;
  icon: React.ReactNode;
  /** 观看进度 0..1；null 不画（未开始 / 看完 / 时长未知） */
  ratio: number | null;
  duration?: string | null;
}

/** 16:9 缩略图：B 站条目显示封面（加载失败退回图标），左上角「B 站」角标，右下角时长胶囊；底边观看进度 */
const MediaThumb: React.FC<MediaThumbProps> = ({ item, icon, ratio, duration }) => {
  const { t } = useTranslation(['mediaStudio']);
  const [coverFailed, setCoverFailed] = useState(false);
  const cover = item.coverUrl && !coverFailed ? item.coverUrl : null;
  return (
    <span
      className="relative flex h-12 w-[86px] shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-shell-control)] bg-[color:var(--surface-muted)] text-muted-foreground"
    >
      {cover ? (
        // referrerPolicy 必须写在 src 前：WebKit 一拿到 src 就发请求，带本地 Referer 会被图床 403
        <img
          referrerPolicy="no-referrer"
          src={cover}
          alt=""
          loading="lazy"
          draggable={false}
          onError={() => setCoverFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <span aria-hidden="true">{icon}</span>
      )}
      {item.isLink ? (
        <span
          className="absolute left-1 top-1 rounded px-1 text-2xs font-medium leading-4 text-white"
          style={{ background: 'rgb(0 0 0 / 55%)' }}
          data-media-link-badge=""
        >
          {t('mediaStudio:row.bilibiliBadge')}
        </span>
      ) : null}
      {duration ? (
        <span
          className="pointer-events-none absolute bottom-1 right-1 rounded bg-black/65 px-1 font-mono text-2xs leading-3.5 tabular-nums text-white"
          aria-hidden="true"
        >
          {duration}
        </span>
      ) : null}
      {ratio !== null ? (
        <span
          className="absolute inset-x-0 bottom-0 block h-[3px] bg-black/25"
          role="progressbar"
          aria-label={t('mediaStudio:row.progress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(ratio * 100)}
        >
          <span className="block h-full bg-primary" style={{ width: `${Math.round(ratio * 100)}%` }} />
        </span>
      ) : null}
    </span>
  );
};

export interface MediaLibraryRowProps {
  item: MediaLibraryItem;
  now: number;
  onOpen: (item: MediaLibraryItem) => void;
  onAction: (item: MediaLibraryItem, action: MediaRowAction) => void;
  /** 多选模式：点行切换勾选 */
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (item: MediaLibraryItem) => void;
  touchPrimary: boolean;
  /** 进入多选并勾选该行 */
  onSelectItem: (item: MediaLibraryItem) => void;
  /** 分组视图：所在分组已在分组标题里，元信息不再重复文件夹名 */
  hideFolder?: boolean;
}

/** 勾选框外观（整行是 role=checkbox 的按钮，不能再嵌套一个按钮） */
const SelectMark: React.FC<{ checked: boolean }> = ({ checked }) => (
  <span
    aria-hidden="true"
    data-media-row-check={checked ? 'checked' : 'unchecked'}
    className={cn(
      'flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[4px] border transition-colors',
      checked ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-transparent',
    )}
  >
    {checked ? <Check size={12} weight="bold" /> : null}
  </span>
);

export const MediaLibraryRow = memo(function MediaLibraryRow({
  item,
  now,
  onOpen,
  onAction,
  selectMode = false,
  selected = false,
  onToggleSelect,
  touchPrimary,
  onSelectItem,
  hideFolder = false,
}: MediaLibraryRowProps) {
  const { t, i18n } = useTranslation(['mediaStudio', 'learningHub', 'common']);
  // 状态徽章只渲染一处：手机与元信息同行，桌面在行尾（不能靠 sm:hidden——
  // study-shell-badge 自带 display 会盖掉 hidden，导致两处同时出现）
  const { isSmallScreen } = useBreakpoint();
  const inlineChip = isSmallScreen || touchPrimary;
  const touchMenu = touchPrimary && !selectMode;
  const desktopSelect = useLongPress({
    onLongPress: () => onSelectItem(item),
    disabled: touchPrimary || selectMode,
  });

  const duration = formatDuration(item.durationMs);
  const ratio = watchRatio(item);
  const finished = Boolean(item.progress?.finished);
  const hasTranscript = item.transcript.completedSegments > 0;
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'zh-CN';
  const meta = [
    item.lastWatchedAt
      ? t('mediaStudio:row.lastWatched', { time: formatRelativeTime(item.lastWatchedAt, now, locale) })
      : t('mediaStudio:row.notStarted'),
    item.cardCount ? t('mediaStudio:row.cards', { count: item.cardCount }) : null,
    item.questionCount ? t('mediaStudio:row.questions', { count: item.questionCount }) : null,
    hideFolder ? null : item.folderName,
  ].filter(Boolean).join(' · ');

  const Icon = item.isLink ? Television : item.kind === 'audio' ? MusicNotes : FilmStrip;
  const displayName = item.isLink ? stripBilibiliExtension(item.name) : item.name;
  const act = useCallback((action: MediaRowAction) => onAction(item, action), [item, onAction]);

  const rowButton = (
    <DsButton
      variant="ghost"
      onClick={() => (selectMode ? onToggleSelect?.(item) : onOpen(item))}
      {...(!touchPrimary ? desktopSelect.bind : undefined)}
      {...(selectMode
        ? { role: 'checkbox', 'aria-checked': selected, 'aria-label': t('mediaStudio:select.row', { name: displayName }) }
        : { 'aria-label': t('mediaStudio:row.open', { name: displayName }) })}
      className="!h-auto min-w-0 flex-1 !justify-start gap-3 !p-0 text-left hover:!bg-transparent"
    >
      {selectMode ? <SelectMark checked={selected} /> : null}
      <MediaThumb item={item} icon={<Icon size={20} weight="duotone" />} ratio={finished ? null : ratio} duration={duration} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-sm font-medium text-foreground">{displayName}</span>
          {finished ? (
            <CheckCircle size={14} weight="fill" className="shrink-0 text-success" aria-label={t('mediaStudio:row.finished')} />
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-2">
          {/* 手机：状态徽章与元信息同一行（桌面在行尾） */}
          {inlineChip ? <MediaStatusChip item={item} /> : null}
          <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">{meta}</span>
        </span>
      </span>
    </DsButton>
  );

  return (
    <li data-media-row={item.id}>
      <div
        className={cn(
          'flex min-h-16 items-center gap-3 border-b border-border/30 px-3 py-2.5 transition-colors hover:bg-foreground/[0.03]',
          selectMode && selected && 'rounded-lg border-transparent bg-primary/[0.06] ring-1 ring-inset ring-primary/45',
        )}
      >
        {!touchMenu && rowButton}
        {!inlineChip && <MediaStatusChip item={item} />}

        {selectMode ? null : (
          <AppMenu
            mode={touchMenu ? 'context' : 'dropdown'}
            className={touchMenu ? 'min-w-0 flex-1' : undefined}
          >
            <AppMenuTrigger asChild longPress={touchMenu}>
              {touchMenu ? rowButton : (
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  aria-label={t('mediaStudio:row.more', { name: displayName })}
                  title={t('common:more')}
                  className="!h-8 !w-8 shrink-0 text-muted-foreground"
                >
                  <DotsThree size={18} weight="bold" aria-hidden="true" />
                </DsButton>
              )}
            </AppMenuTrigger>
            <AppMenuContent align="end" width={220} maxHeight={touchMenu ? 'min(320px, 60dvh)' : undefined}>
              {touchMenu && (
                <AppMenuItem icon={<CheckSquare size={15} aria-hidden="true" />} onClick={() => onSelectItem(item)}>
                  {t('mediaStudio:select.toggle')}
                </AppMenuItem>
              )}
              <AppMenuItem icon={<FileArrowUp size={15} aria-hidden="true" />} onClick={() => act({ type: 'importSubtitle' })}>
                {t('learningHub:mediaTranscript.import')}
              </AppMenuItem>
              <AppMenuItem icon={<Television size={15} aria-hidden="true" />} onClick={() => act({ type: 'bilibiliSubtitle' })}>
                {item.isLink ? t('learningHub:mediaBilibili.refetch') : t('learningHub:mediaBilibili.fromLink')}
              </AppMenuItem>
              {(['srt', 'vtt', 'txt'] as const).map((format) => (
                <AppMenuItem
                  key={format}
                  icon={<FileArrowDown size={15} aria-hidden="true" />}
                  disabled={!hasTranscript}
                  onClick={() => act({ type: 'exportSubtitle', format })}
                >
                  {t(
                    format === 'srt'
                      ? 'learningHub:mediaTranscript.exportSrt'
                      : format === 'vtt'
                        ? 'learningHub:mediaTranscript.exportVtt'
                        : 'learningHub:mediaTranscript.exportTxt',
                  )}
                </AppMenuItem>
              ))}
              <AppMenuSeparator />
              <AppMenuItem icon={<PencilSimple size={15} aria-hidden="true" />} onClick={() => act({ type: 'rename' })}>
                {t('mediaStudio:row.rename')}
              </AppMenuItem>
              <AppMenuItem icon={<FolderOpen size={15} aria-hidden="true" />} onClick={() => act({ type: 'reveal' })}>
                {t('mediaStudio:row.reveal')}
              </AppMenuItem>
              <AppMenuSeparator />
              <AppMenuItem icon={<Trash size={15} aria-hidden="true" />} destructive onClick={() => act({ type: 'delete' })}>
                {t('mediaStudio:row.delete')}
              </AppMenuItem>
            </AppMenuContent>
          </AppMenu>
        )}
      </div>
    </li>
  );
});
