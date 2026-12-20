/**
 * 音视频子应用（docs/dev/media-learning/README.md §0.5）
 *
 * 资源库的专用视角：库页（导入 / 筛选 / 进度）↔ 学习页（播放器 + 字幕 / 讲义 / 问答 / 练习）。
 * 宿主：经典壳 'media' 视图（App.tsx）与学习桌面「音视频」窗口（MediaStudioAppWindow）。
 * 当前打开的媒体在 useMediaStudioNavStore，任意入口经 openMediaStudio 进入。
 *
 * 手机：库页套 MobileSlidingLayout（抽屉 = 应用启动器 + 最近在看），学习页顶栏为返回箭头；
 * Android 返回键：菜单 / 弹窗（各自注册的 overlay 档）→ 学习页回库页 → 交给全局。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckSquare, CircleNotch, FilmStrip, Headphones, MusicNotes, Stop, Television, UploadSimple } from '@phosphor-icons/react';
import { stripBilibiliExtension } from '@/features/learning-hub/apps/views/media/bilibiliLinkApi';
import { useMobileHeader } from '@/components/layout/MobileHeaderContext';
import {
  MobileSubviewChromeProvider,
  useMobileSubviewChromeHost,
} from '@/components/layout/MobileSubviewChromeContext';
import { MobileSlidingLayout } from '@/components/layout/MobileSlidingLayout';
import {
  mobileDrawerNavRowClassName,
  mobileDrawerRowIconWrapClassName,
  mobileDrawerRowTitleClassName,
  mobileDrawerSectionLabelClassName,
} from '@/components/layout/mobileDrawerStyles';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import { shellIconButtonClassName } from '@/components/ui/buttonPrimitiveContract';
import { cn } from '@/utils/cn';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useHasDesktopHeaderHost } from '@/components/layout/DesktopHeaderContext';
import { BACK_PRIORITY, registerVisibilityGuardedBackHandler } from '@/app/navigation/androidBackCoordinator';
import type { MediaLibraryItem } from './api';
import { isWatching, sortByRecent } from './libraryModel';
import {
  MEDIA_STUDIO_VIEW,
  mediaStudioPayloadResourceId,
  useMediaStudioNavStore,
} from './mediaStudioNavigation';
import { useMediaLibrary } from './useMediaLibrary';
import { useMediaImport } from './useMediaImport';
import { MediaLibraryPage, type MediaLibraryPosition } from './components/MediaLibraryPage';
import { MediaStudyPage } from './components/MediaStudyPage';

/** 抽屉「最近在看」条数 */
const DRAWER_RECENT_LIMIT = 6;

export interface MediaStudioAppProps {
  /** 视图 / 窗口是否在前台（后台时不播放、不响应引用跳转、不注册顶栏） */
  isActive?: boolean;
  /** 学习桌面窗口启动参数（{ resourceId }） */
  launchPayload?: unknown;
  /** 学习桌面窗口内嵌入：不接管全局移动端顶栏与经典壳顶栏槽位 */
  embedded?: boolean;
  /** 窗口标题回调（学习桌面） */
  onTitleChange?: (title: string | null) => void;
}

export const MediaStudioApp: React.FC<MediaStudioAppProps> = ({
  isActive = true,
  launchPayload,
  embedded = false,
  onTitleChange,
}) => {
  const { t } = useTranslation(['mediaStudio', 'sidebar']);
  const { isSmallScreen } = useBreakpoint();
  const rootRef = useRef<HTMLDivElement>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [studyTitle, setStudyTitle] = useState<string | null>(null);
  const [listeningId, setListeningId] = useState<string | null>(null);
  const libraryPosition = useRef<MediaLibraryPosition>({ filter: 'all', query: '', scrollTop: 0 });
  const [librarySelectMode, setLibrarySelectMode] = useState(false);
  const [bilibiliRequestSeq, setBilibiliRequestSeq] = useState(0);
  const activeResourceId = useMediaStudioNavStore((s) => s.activeResourceId);
  const openStudy = useMediaStudioNavStore((s) => s.openStudy);
  const closeStudy = useMediaStudioNavStore((s) => s.closeStudy);
  const hasDesktopHeaderHost = useHasDesktopHeaderHost();
  const useClassicDesktopHeader = !embedded && !isSmallScreen && hasDesktopHeaderHost;
  const titlebarTarget: HTMLElement | null = null;

  const library = useMediaLibrary(true);
  const importer = useMediaImport({ onImported: () => void library.refresh() });

  // 学习桌面窗口：launchPayload 带资源 id 时直接进学习页
  const payloadResourceId = mediaStudioPayloadResourceId(launchPayload);
  useEffect(() => {
    if (payloadResourceId) openStudy(payloadResourceId);
  }, [payloadResourceId, openStudy]);

  const handleOpen = useCallback((item: MediaLibraryItem) => openStudy(item.id), [openStudy]);
  const refreshLibrary = library.refresh;
  const handleBack = useCallback(() => {
    const player = rootRef.current?.querySelector<HTMLMediaElement>(
      '[data-background-playback="true"] [data-ds-managed-media="true"]',
    );
    if (isSmallScreen && activeResourceId && player && !player.paused && !player.ended) {
      setListeningId(activeResourceId);
    }
    closeStudy();
  }, [activeResourceId, closeStudy, isSmallScreen]);
  useEffect(() => {
    if (activeResourceId) setListeningId(null);
  }, [activeResourceId]);
  const refreshAfterProgress = useCallback(() => {
    if (rootRef.current && !useMediaStudioNavStore.getState().activeResourceId) void refreshLibrary();
  }, [refreshLibrary]);

  const inStudy = Boolean(activeResourceId);
  const title = inStudy ? studyTitle ?? t('mediaStudio:title') : t('mediaStudio:title');

  useEffect(() => {
    if (inStudy || library.items.length === 0) {
      setLibrarySelectMode(false);
    }
  }, [inStudy, library.items.length]);

  useEffect(() => {
    onTitleChange?.(inStudy ? studyTitle : null);
  }, [inStudy, onTitleChange, studyTitle]);

  const hasLibraryItems = library.items.length > 0;
  const hasLibraryError = Boolean(library.error);
  const mobileLibraryRightActions = useMemo(() => {
    if (inStudy || (!hasLibraryItems && !hasLibraryError)) return undefined;
    return (
      <>
        {hasLibraryItems ? (
          <DsButton
            variant="ghost"
            size="icon"
            onClick={() => setLibrarySelectMode((prev) => !prev)}
            aria-pressed={librarySelectMode}
            aria-label={t('mediaStudio:select.toggle')}
            title={t('mediaStudio:select.toggle')}
            data-media-select-toggle=""
            className={cn(
              shellIconButtonClassName,
              librarySelectMode && 'bg-primary/10 text-primary hover:bg-primary/15',
            )}
          >
            <CheckSquare size={19} aria-hidden="true" />
          </DsButton>
        ) : null}
        {!librarySelectMode ? (
          <AppMenu>
            <AppMenuTrigger asChild>
              <DsButton
                variant="ghost"
                size="icon"
                disabled={importer.importing}
                aria-label={t('mediaStudio:import.button')}
                title={t('mediaStudio:import.button')}
                data-media-import=""
                className={shellIconButtonClassName}
              >
                {importer.importing
                  ? <CircleNotch size={19} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  : <UploadSimple size={19} aria-hidden="true" />}
              </DsButton>
            </AppMenuTrigger>
            <AppMenuContent align="end" width={200}>
              <AppMenuItem
                icon={<UploadSimple size={15} aria-hidden="true" />}
                onClick={importer.pick}
                disabled={importer.importing}
              >
                {t('mediaStudio:import.button')}
              </AppMenuItem>
              <AppMenuItem
                icon={<Television size={15} aria-hidden="true" />}
                onClick={() => setBilibiliRequestSeq((seq) => seq + 1)}
              >
                {t('mediaStudio:import.bilibili')}
              </AppMenuItem>
            </AppMenuContent>
          </AppMenu>
        ) : null}
      </>
    );
  }, [hasLibraryError, hasLibraryItems, importer.importing, importer.pick, inStudy, librarySelectMode, t]);

  const { activeSubviewChrome, subviewChromeHost } = useMobileSubviewChromeHost();
  const effectiveMobileRightActions =
    inStudy && activeSubviewChrome?.rightActions !== undefined
      ? activeSubviewChrome.rightActions
      : mobileLibraryRightActions;

  useMobileHeader('media', {
    title,
    subtitle: inStudy ? t('mediaStudio:title') : undefined,
    showMenu: !inStudy,
    showBackArrow: inStudy,
    onMenuClick: inStudy ? handleBack : () => setDrawerOpen((open) => !open),
    rightActions: effectiveMobileRightActions,
  }, [title, inStudy, handleBack, effectiveMobileRightActions, t, isActive], isActive && !embedded);

  // Android 返回：学习页 → 库页（菜单 / 弹窗以 overlay 档先行处理）
  useEffect(() => {
    if (!isSmallScreen || !isActive || !inStudy) return;
    return registerVisibilityGuardedBackHandler(rootRef, () => {
      handleBack();
      return true;
    }, BACK_PRIORITY.view);
  }, [handleBack, inStudy, isActive, isSmallScreen]);

  const recent = useMemo(
    () => sortByRecent(library.items.filter((item) => isWatching(item) || item.lastWatchedAt)).slice(0, DRAWER_RECENT_LIMIT),
    [library.items],
  );

  const hideInternalTitle = embedded && !isSmallScreen;

  const mountedResourceId = activeResourceId ?? listeningId;
  const content = (
    <div className="flex h-full min-h-0 flex-col">
      {mountedResourceId && (
        <div
          hidden={!inStudy}
          className={inStudy ? 'min-h-0 flex-1' : 'hidden'}
          onEndedCapture={() => setListeningId(null)}
        >
          <MediaStudyPage
            key={mountedResourceId}
            resourceId={mountedResourceId}
            isActive={isActive && inStudy}
            isSmallScreen={isSmallScreen}
            titlebarTarget={titlebarTarget}
            useClassicDesktopHeader={useClassicDesktopHeader}
            hideInternalTitle={hideInternalTitle}
            onBack={handleBack}
            onProgressSettled={refreshAfterProgress}
            onTitleChange={setStudyTitle}
          />
        </div>
      )}
      {!inStudy && listeningId && (
        <div className="flex shrink-0 items-center gap-1 border-b border-border/35 bg-background px-2">
          <DsButton
            variant="ghost"
            className="min-w-0 flex-1 justify-start gap-2"
            onClick={() => openStudy(listeningId)}
          >
            <Headphones size={16} className="shrink-0 text-primary" aria-hidden="true" />
            <span className="truncate">{studyTitle || t('mediaStudio:title')}</span>
          </DsButton>
          <DsButton variant="ghost" iconOnly aria-label={t('mediaStudio:study.stopListening')} onClick={() => setListeningId(null)}>
            <Stop size={16} aria-hidden="true" />
          </DsButton>
        </div>
      )}
      {!inStudy && (
        <div className="min-h-0 flex-1">
          <MediaLibraryPage
            positionRef={libraryPosition}
            library={library}
            importer={importer}
            onOpen={handleOpen}
            onOpenId={openStudy}
            isSmallScreen={isSmallScreen}
            titlebarTarget={titlebarTarget}
            useClassicDesktopHeader={useClassicDesktopHeader}
            hideInternalTitle={hideInternalTitle}
            selectMode={librarySelectMode}
            onSelectModeChange={setLibrarySelectMode}
            bilibiliRequestSeq={bilibiliRequestSeq}
            mobileHeaderActionsActive={isSmallScreen && !embedded}
          />
        </div>
      )}
    </div>
  );

  const drawer = (
    <nav className="min-h-0 space-y-0.5 pb-1 pt-1 text-foreground" aria-label={t('mediaStudio:drawer.recent')}>
      <span className={mobileDrawerSectionLabelClassName}>{t('mediaStudio:drawer.recent')}</span>
      {recent.length === 0 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{t('mediaStudio:drawer.empty')}</p>
      ) : recent.map((item) => {
        const Icon = item.isLink ? Television : item.kind === 'audio' ? MusicNotes : FilmStrip;
        return (
          <DsButton
            key={item.id}
            variant="ghost"
            className={mobileDrawerNavRowClassName(activeResourceId === item.id)}
            aria-current={activeResourceId === item.id ? 'page' : undefined}
            onClick={() => {
              openStudy(item.id);
              setDrawerOpen(false);
            }}
          >
            <span className={mobileDrawerRowIconWrapClassName}><Icon size={16} weight="duotone" /></span>
            <span className={mobileDrawerRowTitleClassName}>
              {item.isLink ? stripBilibiliExtension(item.name) : item.name}
            </span>
          </DsButton>
        );
      })}
    </nav>
  );

  return (
    <div
      ref={rootRef}
      className="flex h-full w-full min-w-0 flex-col overflow-hidden bg-background"
      data-media-studio={inStudy ? 'study' : 'library'}
    >
      {isSmallScreen && !embedded ? (
        <MobileSlidingLayout
          sidebar={drawer}
          sidebarOpen={drawerOpen}
          onSidebarOpenChange={setDrawerOpen}
          // 学习页自己处理返回；播放器 / 字幕有自己的手势
          enableGesture={!inStudy}
          showSidebarAppNavigation
          showContentOverlay
          className="flex-1 min-h-0"
        >
          <MobileSubviewChromeProvider value={subviewChromeHost}>
            {content}
          </MobileSubviewChromeProvider>
        </MobileSlidingLayout>
      ) : content}
    </div>
  );
};

export default MediaStudioApp;
