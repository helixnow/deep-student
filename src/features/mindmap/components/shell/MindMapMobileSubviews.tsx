import React, { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  Article,
  ArrowsInLineVertical,
  ArrowsOutLineVertical,
  BookOpen,
  Check,
  CornersOut,
  ClockCounterClockwise,
  EyeSlash,
  FileCode,
  FileMd,
  FilePdf,
  FilePng,
  FileSvg,
  FileTxt,
  FileZip,
  FloppyDisk,
  GitBranch,
  Heartbeat,
  MagnifyingGlass,
  Palette,
  Presentation,
  SelectionPlus,
  ShareNetwork,
  SlidersHorizontal,
  TextAa,
  Tray,
  TreeStructure,
  Upload,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { ScrollArea } from '@/components/ui/scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { useMindMapStore, useMindMapStoreApi } from '../../store';
import { StructureSelector } from '../mindmap/StructureSelector';
import { StyleSettings } from '../toolbar/StylePanel';
import { ShortcutHelpPanel } from '../toolbar/ShortcutHelpPanel';
import { VersionHistoryPanel } from '../toolbar/VersionHistoryPanel';
import { exportMindMapSelectionToHandoutNote } from '../../interop/handoutExport';
import { findNodeById } from '../../utils/node/find';
import type { MindMapKeymap } from '../../utils/mindmapPreferences';

export type MindMapMobileOverlay = 'structure' | 'style' | 'more' | 'shortcuts' | 'versions' | null;

export interface MindMapMobileSubviewsProps {
  resourceId?: string;
  currentView: 'outline' | 'mindmap';
  keymap: MindMapKeymap;
  overlayPanel: MindMapMobileOverlay;
  onOverlayPanelChange: (panel: MindMapMobileOverlay) => void;
  showMasteryOverlay: boolean;
  mobileFormatOpen?: boolean;
  onToggleMobileFormat?: () => void;
  onFitView?: () => void;
  onOpenSearch: () => void;
  onEnterPresentation: () => void;
  onToggleMasteryOverlay: () => void;
  onStartAssociation: () => void;
  onImport: () => void;
  onExport: (format: string) => void;
  isExporting?: boolean;
}

const MobileMenuRow: React.FC<{
  icon?: React.ReactNode;
  label: string;
  badge?: number;
  checked?: boolean;
  disabled?: boolean;
  testId?: string;
  onClick: () => void;
}> = ({ icon, label, badge, checked, disabled, testId, onClick }) => (
  <DsButton
    variant="ghost"
    className="w-full py-2.5 !justify-start gap-3 px-3 rounded-md text-sm text-[var(--mm-text)] motion-reduce:transition-none"
    disabled={disabled}
    data-testid={testId}
    onClick={onClick}
  >
    <span className="w-5 h-5 flex items-center justify-center shrink-0 text-[var(--mm-text-secondary)]">
      {icon}
    </span>
    <span className="flex-1 text-left truncate">{label}</span>
    {typeof badge === 'number' && badge > 0 && (
      <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-[var(--mm-primary-soft)] text-[var(--mm-primary)] text-[11px] leading-5 font-mono tabular-nums text-center shrink-0">
        {badge > 99 ? '99+' : badge}
      </span>
    )}
    {checked && <Check size={16} className="text-[var(--mm-primary)] shrink-0" />}
  </DsButton>
);

const MobileMenuGroup: React.FC<{ title: string; children: React.ReactNode }> = ({
  title,
  children,
}) => (
  <div className="mb-2">
    <div className="h-8 flex items-end px-3 pb-1 text-[11px] font-medium text-[var(--mm-text-muted)]">
      {title}
    </div>
    {children}
  </div>
);

/** 仅在移动端「更多」子屏打开时挂载，零常态 store 订阅 */
const MobileMorePanel: React.FC<{
  resourceId?: string;
  currentView: 'outline' | 'mindmap';
  showMasteryOverlay: boolean;
  mobileFormatOpen?: boolean;
  onToggleMobileFormat?: () => void;
  onFitView?: () => void;
  onClose: () => void;
  onOpenMobileStructure: () => void;
  onOpenMobileStyle: () => void;
  onOpenSearch: () => void;
  onEnterPresentation: () => void;
  onToggleMasteryOverlay: () => void;
  onStartAssociation: () => void;
  onOpenVersionHistory: () => void;
  onImport: () => void;
  onExport: (format: string) => void;
  isExporting?: boolean;
}> = ({
  resourceId,
  currentView,
  showMasteryOverlay,
  mobileFormatOpen = false,
  onToggleMobileFormat,
  onFitView,
  onClose,
  onOpenMobileStructure,
  onOpenMobileStyle,
  onOpenSearch,
  onEnterPresentation,
  onToggleMasteryOverlay,
  onStartAssociation,
  onOpenVersionHistory,
  onImport,
  onExport,
  isExporting = false,
}) => {
  const { t } = useTranslation(['mindmap', 'common']);
  const isMindMapView = currentView !== 'outline';
  const storeApi = useMindMapStoreApi();
  const canUndo = useMindMapStore((state) => state.history.past.length > 0);
  const canRedo = useMindMapStore((state) => state.history.future.length > 0);
  const isDirty = useMindMapStore((state) => state.isDirty);
  const isSaving = useMindMapStore((state) => state.isSaving);
  const save = useMindMapStore((state) => state.save);
  const stagingCount = useMindMapStore((state) => state.document.stagingExcerpts?.length ?? 0);
  const stagingTrayOpen = useMindMapStore((state) => state.stagingTrayOpen);
  const setStagingTrayOpen = useMindMapStore((state) => state.setStagingTrayOpen);
  const autoExcerptEnabled = useMindMapStore((state) => state.autoExcerptEnabled);
  const setAutoExcerptEnabled = useMindMapStore((state) => state.setAutoExcerptEnabled);
  const reciteMode = useMindMapStore((state) => state.reciteMode);
  const setReciteMode = useMindMapStore((state) => state.setReciteMode);
  const hideCompleted = useMindMapStore((state) => state.hideCompleted);
  const setHideCompleted = useMindMapStore((state) => state.setHideCompleted);
  const expandAll = useMindMapStore((state) => state.expandAll);
  const collapseAll = useMindMapStore((state) => state.collapseAll);
  const collapseToDepth = useMindMapStore((state) => state.collapseToDepth);

  const closeThen = useCallback(
    (action: () => void) => () => {
      onClose();
      action();
    },
    [onClose],
  );

  const isStoreExporting = useMindMapStore((state) => state.isExporting);
  const exportBusy = Boolean(isExporting || isStoreExporting);
  const exportingHandoutRef = useRef(false);
  const [exportingHandout, setExportingHandout] = useState(false);

  const handleExportHandout = useCallback(() => {
    if (!resourceId || exportingHandoutRef.current) return;
    const state = storeApi.getState();
    const selectedIds =
      state.selection.length > 0
        ? state.selection
        : state.focusedNodeId
          ? [state.focusedNodeId]
          : [state.document.root.id];
    const nodes = selectedIds
      .map((id) => findNodeById(state.document.root, id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    if (nodes.length === 0) return;

    exportingHandoutRef.current = true;
    setExportingHandout(true);
    void exportMindMapSelectionToHandoutNote({
      nodes,
      mindmapId: resourceId,
      mindmapTitle: state.document.root.text,
      defaultNoteSuffix: t('mindmap:mn5.exportHandoutSuffix', { defaultValue: '讲义' }),
    })
      .then((outcome) => {
        showGlobalNotification(
          'success',
          t('mindmap:mn5.exportHandoutSuccess', {
            defaultValue: '已导出讲义笔记「{{title}}」',
            title: outcome.noteTitle,
          }),
        );
      })
      .catch((err) => {
        showGlobalNotification(
          'error',
          t('mindmap:mn5.exportHandoutFailed', {
            defaultValue: '导出讲义笔记失败：{{error}}',
            error: getErrorMessage(err),
          }),
        );
      })
      .finally(() => {
        exportingHandoutRef.current = false;
        setExportingHandout(false);
      });
  }, [resourceId, storeApi, t]);

  return (
    <div
      className="mm-mobile-subview absolute inset-0 z-50 md:hidden flex flex-col bg-[var(--mm-bg)]"
      data-testid="mm-mobile-more-subview"
      role="region"
      aria-label={t('mindmap:toolbar.moreActions')}
    >
      <ScrollArea
        className="flex-1 min-h-0"
        viewportClassName="mm-mobile-subview-scroll px-1 py-1"
      >
        <div className="grid grid-cols-2 gap-1">
          <MobileMenuRow
            icon={<ArrowCounterClockwise size={18} />}
            label={t('mindmap:toolbar.undo')}
            disabled={!canUndo}
            onClick={closeThen(() => storeApi.getState().undo())}
          />
          <MobileMenuRow
            icon={<ArrowClockwise size={18} />}
            label={t('mindmap:toolbar.redo')}
            disabled={!canRedo}
            onClick={closeThen(() => storeApi.getState().redo())}
          />
        </div>
        <MobileMenuGroup title={t('mindmap:menu.groupView', { defaultValue: '视图' })}>
          {isMindMapView && (
            <>
              {onFitView && (
                <MobileMenuRow
                  icon={<CornersOut size={18} />}
                  label={t('mindmap:contextMenu.fitView')}
                  onClick={closeThen(onFitView)}
                />
              )}
              <MobileMenuRow
                icon={<GitBranch size={18} />}
                label={t('mindmap:toolbar.structure')}
                onClick={onOpenMobileStructure}
              />
              <MobileMenuRow
                icon={<Palette size={18} />}
                label={t('mindmap:toolbar.style')}
                onClick={onOpenMobileStyle}
              />
              {onToggleMobileFormat && (
                <MobileMenuRow
                  icon={<TextAa size={18} />}
                  label={t('mindmap:toolbar.nodeFormat')}
                  checked={mobileFormatOpen}
                  disabled={reciteMode}
                  onClick={closeThen(onToggleMobileFormat)}
                />
              )}
            </>
          )}
          <MobileMenuRow
            icon={<Tray size={18} />}
            label={t('mindmap:mn5.stagingTrayTitle')}
            badge={stagingCount}
            checked={stagingTrayOpen}
            disabled={reciteMode}
            onClick={closeThen(() => setStagingTrayOpen(!stagingTrayOpen))}
          />
          <MobileMenuRow
            icon={<MagnifyingGlass size={18} />}
            label={t('mindmap:toolbar.search')}
            onClick={closeThen(onOpenSearch)}
          />
          {isMindMapView && (
            <MobileMenuRow
              icon={<Presentation size={18} />}
              label={t('mindmap:presentation.enter')}
              onClick={closeThen(onEnterPresentation)}
            />
          )}
          <MobileMenuRow
            icon={<ArrowsOutLineVertical size={18} />}
            label={t('mindmap:toolbar.expandAll')}
            onClick={closeThen(() => expandAll())}
          />
          <MobileMenuRow
            icon={<ArrowsInLineVertical size={18} />}
            label={t('mindmap:toolbar.collapseAll')}
            onClick={closeThen(() => collapseAll())}
          />
          <MobileMenuRow
            label={t('mindmap:toolbar.collapseToLevel', { level: 1 })}
            onClick={closeThen(() => collapseToDepth(1))}
          />
          <MobileMenuRow
            label={t('mindmap:toolbar.collapseToLevel', { level: 2 })}
            onClick={closeThen(() => collapseToDepth(2))}
          />
          <MobileMenuRow
            label={t('mindmap:toolbar.collapseToLevel', { level: 3 })}
            onClick={closeThen(() => collapseToDepth(3))}
          />
        </MobileMenuGroup>

        <MobileMenuGroup title={t('mindmap:toolbar.learning')}>
          <MobileMenuRow
            icon={<SelectionPlus size={18} />}
            label={t('mindmap:mn5.autoExcerptToggle')}
            checked={autoExcerptEnabled}
            disabled={reciteMode}
            onClick={() => setAutoExcerptEnabled(!autoExcerptEnabled)}
          />
          <MobileMenuRow
            icon={<BookOpen size={18} />}
            label={reciteMode ? t('mindmap:recite.exit') : t('mindmap:recite.title')}
            checked={reciteMode}
            onClick={closeThen(() => setReciteMode(!reciteMode))}
          />
          {isMindMapView && (
            <MobileMenuRow
              icon={<Heartbeat size={18} />}
              label={t('mindmap:toolbar.masteryOverlay', { defaultValue: '掌握度' })}
              checked={showMasteryOverlay}
              testId="mm-mobile-more-mastery"
              onClick={closeThen(onToggleMasteryOverlay)}
            />
          )}
          <MobileMenuRow
            icon={<EyeSlash size={18} />}
            label={t('mindmap:toolbar.hideCompleted')}
            checked={hideCompleted}
            onClick={() => setHideCompleted(!hideCompleted)}
          />
          {isMindMapView && (
            <MobileMenuRow
              icon={<ShareNetwork size={18} />}
              label={t('mindmap:association.add')}
              onClick={closeThen(onStartAssociation)}
            />
          )}
          <MobileMenuRow
            icon={<Article size={18} />}
            label={t('mindmap:mn5.exportHandout', { defaultValue: '导出讲义笔记' })}
            disabled={!resourceId || exportingHandout}
            testId="mm-mobile-export-handout"
            onClick={() => {
              if (exportingHandoutRef.current) return;
              handleExportHandout();
              onClose();
            }}
          />
        </MobileMenuGroup>

        <MobileMenuGroup title={t('mindmap:menu.groupData', { defaultValue: '数据' })}>
          <MobileMenuRow
            icon={<FloppyDisk size={18} />}
            label={
              isSaving
                ? t('mindmap:toolbar.saving')
                : isDirty
                  ? t('mindmap:toolbar.save')
                  : t('mindmap:toolbar.saved')
            }
            disabled={!isDirty || isSaving}
            onClick={closeThen(() => {
              void save();
            })}
          />
          <MobileMenuRow
            icon={<ClockCounterClockwise size={18} />}
            label={t('mindmap:versions.title')}
            onClick={closeThen(onOpenVersionHistory)}
          />
          <MobileMenuRow
            icon={<Upload size={18} />}
            label={t('mindmap:import.title')}
            onClick={closeThen(onImport)}
          />
          <MobileMenuRow
            icon={<FileMd size={18} />}
            label={t('mindmap:export.exportMarkdown')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('markdown'))}
          />
          <MobileMenuRow
            icon={<FileCode size={18} />}
            label={t('mindmap:export.exportMermaid')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('mermaid'))}
          />
          <MobileMenuRow
            icon={<TreeStructure size={18} />}
            label={t('mindmap:export.exportOpml')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('opml'))}
          />
          <MobileMenuRow
            icon={<TreeStructure size={18} />}
            label={t('mindmap:export.exportFreemind')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('freemind'))}
          />
          <MobileMenuRow
            icon={<FileCode size={18} />}
            label={t('mindmap:export.dialogExportJson')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('json'))}
          />
          <MobileMenuRow
            icon={<FileZip size={18} />}
            label={t('mindmap:export.exportXmind')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('xmind'))}
          />
          <MobileMenuRow
            icon={<FileTxt size={18} />}
            label={t('mindmap:export.exportText')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('text'))}
          />
          <MobileMenuRow
            icon={<FilePng size={18} />}
            label={t('mindmap:export.exportPng')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('png'))}
          />
          <MobileMenuRow
            icon={<SlidersHorizontal size={18} />}
            label={t('mindmap:export.pngOptions')}
            disabled={exportBusy}
            testId="mm-export-png-options"
            onClick={closeThen(() => onExport('png-options'))}
          />
          <MobileMenuRow
            icon={<FileSvg size={18} />}
            label={t('mindmap:export.exportPureSvg')}
            disabled={exportBusy}
            testId="mm-mobile-export-pure-svg"
            onClick={closeThen(() => onExport('pure-svg'))}
          />
          <MobileMenuRow
            icon={<FilePdf size={18} />}
            label={t('mindmap:export.exportPdf')}
            disabled={exportBusy}
            onClick={closeThen(() => onExport('pdf'))}
          />
        </MobileMenuGroup>
      </ScrollArea>
    </div>
  );
};

/**
 * 移动端全屏内联子屏集合（结构 / 样式 / 快捷键 / 更多），
 * 仅在 `< 768px` 视口显示并覆盖内容区。
 */
export const MindMapMobileSubviews: React.FC<MindMapMobileSubviewsProps> = React.memo(
  ({
    resourceId,
    currentView,
    keymap,
    overlayPanel,
    onOverlayPanelChange,
    showMasteryOverlay,
    mobileFormatOpen,
    onToggleMobileFormat,
    onFitView,
    onOpenSearch,
    onEnterPresentation,
    onToggleMasteryOverlay,
    onStartAssociation,
    onImport,
    onExport,
    isExporting = false,
  }) => {
    const { t } = useTranslation(['mindmap', 'common']);
    const close = useCallback(() => onOverlayPanelChange(null), [onOverlayPanelChange]);

    return (
      <>
        {overlayPanel === 'shortcuts' && (
          <div className="mm-mobile-subview absolute inset-0 z-50 md:hidden bg-[var(--mm-bg)]">
            <ShortcutHelpPanel
              mobile
              view={currentView}
              keymap={keymap}
              onClose={close}
            />
          </div>
        )}

        {overlayPanel === 'versions' && resourceId && (
          <div
            className="mm-mobile-subview absolute inset-0 z-50 md:hidden flex flex-col bg-[var(--mm-bg)]"
            data-testid="mm-mobile-versions-subview"
          >
            <VersionHistoryPanel
              mindmapId={resourceId}
              mobile
              onClose={close}
            />
          </div>
        )}

        {currentView === 'mindmap' && (overlayPanel === 'structure' || overlayPanel === 'style') && (
          <div
            className="mm-mobile-subview mm-mobile-preview-panel relative z-50 flex flex-col"
            data-testid={`mm-mobile-${overlayPanel}-subview`}
            role="region"
            aria-label={t(overlayPanel === 'structure' ? 'mindmap:selectStructure' : 'mindmap:toolbar.styleSettings')}
          >
            <div className="mm-preview-actions">
              <SegmentedControl<'structure' | 'style'>
                ariaLabel={t('mindmap:toolbar.view')}
                size="compact"
                value={overlayPanel}
                onValueChange={onOverlayPanelChange}
                options={[
                  { value: 'structure', label: t('mindmap:toolbar.structure') },
                  { value: 'style', label: t('mindmap:toolbar.style') },
                ]}
              />
              <DsButton variant="ghost" onClick={close} data-testid="mm-mobile-preview-done">
                <Check size={18} weight="bold" />
                {t('mindmap:touchEdit.done')}
              </DsButton>
            </div>
            <ScrollArea
              key={overlayPanel}
              className="flex-1 min-h-0"
              viewportClassName="mm-mobile-subview-scroll p-2"
            >
              {overlayPanel === 'structure'
                ? <StructureSelector placement="inline" />
                : <StyleSettings placement="inline" />}
            </ScrollArea>
          </div>
        )}

        {overlayPanel === 'more' && (
          <MobileMorePanel
            resourceId={resourceId}
            currentView={currentView}
            showMasteryOverlay={showMasteryOverlay}
            mobileFormatOpen={mobileFormatOpen}
            onToggleMobileFormat={onToggleMobileFormat}
            onFitView={onFitView}
            onClose={close}
            onOpenMobileStructure={() => onOverlayPanelChange('structure')}
            onOpenMobileStyle={() => onOverlayPanelChange('style')}
            onOpenSearch={onOpenSearch}
            onEnterPresentation={onEnterPresentation}
            onToggleMasteryOverlay={onToggleMasteryOverlay}
            onStartAssociation={onStartAssociation}
            onOpenVersionHistory={() => onOverlayPanelChange('versions')}
            onImport={onImport}
            onExport={onExport}
            isExporting={isExporting}
          />
        )}
      </>
    );
  },
);

MindMapMobileSubviews.displayName = 'MindMapMobileSubviews';
