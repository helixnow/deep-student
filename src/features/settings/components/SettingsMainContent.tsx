import React from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { DsAlertDialog, DsDialog, DsDialogHeader, DsDialogTitle, DsDialogDescription, DsDialogBody, DsDialogFooter } from '@/components/ui/DsDialog';
import { DsButton } from '@/components/ui/DsButton';
import { ShellViewSwitch } from '@/components/ui/ShellViewSwitch';
import { cn } from '@/utils/cn';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import type { SlotEntry } from '@/ui-kernel/slots';
import type { SettingsSection, SettingsSectionPlacement, SettingsSectionPropsFactories } from '@/ui-kernel/contracts/settings';
import { SectionContent } from '@/ui-plugins/official/settings/SectionContent';
import type { SettingsSidebarCategory } from './useSettingsNavigation';
import { SettingsCategoryHeader } from './SettingsCategoryHeader';
import { SettingsMcpPreviewBody } from './SettingsMcpPreviewBody';
import { SettingsMcpPolicyDialog } from './SettingsMcpPolicyDialog';
import type { McpPolicyModalState, McpPreviewState } from './mcp-editor/types';
import type { SystemConfig } from './types';

/** 多列/双栏重型设置分区保留宽画布；其余线性表单分区统一收口至 52rem 防止左右扫视断裂 */
const WIDE_SETTINGS_TABS = new Set([
  'models',
  'apis',
  'mcp',
  'skills',
  'plugins',
  'memory',
  'usage',
]);

const SettingsTabFallback = () => {
  const { t } = useTranslation(['settings']);
  return (
    <div
      className="wb-sys-skeleton min-h-[360px] w-full rounded-xl bg-muted/20"
      role="status"
      aria-label={t('settings:loading', { defaultValue: 'Loading settings' })}
    />
  );
};

/**
 * 设置页主内容区：分区头部 + 滚动容器 + 当前分区内容 + 全局 MCP 弹窗。
 *
 * 只做布局与分区渲染编排，分区数据仍由外壳通过 getProps 提供；
 * 桌面/移动两种承载方式共用同一份结构（mobilePageMode 控制内边距与滚动样式）。
 */
export function SettingsMainContent({
  activeTab,
  setActiveTab,
  activeCategory,
  activeSectionEntry,
  settingsNavigationId,
  mobilePageMode,
  mobileVendorDetailOpen,
  effectiveMobilePanelMode,
  isSmallScreen,
  isMobile,
  setSettingsScrollElement,
  sectionProps,
  t,
  mcpPreview,
  stripMcpPrefix,
  handleClosePreview,
  mcpPolicyModal,
  setMcpPolicyModal,
  renderMcpToolEditor,
  invoke,
  setConfig,
}: {
  activeTab: string;
  setActiveTab: (tab: string) => void;
  activeCategory: SettingsSidebarCategory | undefined;
  activeSectionEntry: SlotEntry<SettingsSection> | undefined;
  settingsNavigationId: string;
  mobilePageMode: boolean;
  mobileVendorDetailOpen: boolean;
  effectiveMobilePanelMode: boolean;
  isSmallScreen: boolean;
  isMobile: boolean;
  setSettingsScrollElement: (el: HTMLDivElement | null) => void;
  sectionProps: SettingsSectionPropsFactories;
  t: TFunction;
  mcpPreview: McpPreviewState;
  stripMcpPrefix: (raw?: string | null) => string;
  handleClosePreview: () => void;
  mcpPolicyModal: McpPolicyModalState;
  setMcpPolicyModal: Dispatch<SetStateAction<McpPolicyModalState>>;
  renderMcpToolEditor: () => React.ReactNode;
  invoke: typeof tauriInvoke | null;
  setConfig: Dispatch<SetStateAction<SystemConfig>>;
}) {
  const localViewportRef = React.useRef<HTMLDivElement | null>(null);
  const contentWrapRef = React.useRef<HTMLDivElement | null>(null);
  // 等待实际分区挂载再恢复。退出动画和 Suspense 期间，视口里可能还是上一页。
  const tabOffsets = React.useRef(new Map<string, number>());
  const handlePanelRef = React.useCallback((panel: HTMLDivElement | null) => {
    const viewport = localViewportRef.current ?? panel?.closest<HTMLElement>('.settings-scroll-viewport');
    if (!viewport) return;
    if (panel) viewport.scrollTop = tabOffsets.current.get(activeTab) ?? 0;
    else tabOffsets.current.set(activeTab, viewport.scrollTop);
  }, [activeTab]);
  const pendingTabChange = useSettingsShellStore((state) => state.pendingTabChange);
  const confirmPendingTabChange = useSettingsShellStore((state) => state.confirmPendingTabChange);
  const cancelPendingTabChange = useSettingsShellStore((state) => state.cancelPendingTabChange);

  const handleCategoryTabChange = React.useCallback(
    (nextTab: string) => {
      if (nextTab === activeTab) return;
      const store = useSettingsShellStore.getState();
      if (store.hasDirtySettings()) {
        store.requestTabChange(nextTab);
        return;
      }
      setActiveTab(nextTab);
    },
    [activeTab, setActiveTab],
  );

  const handleConfirmPendingTabChange = React.useCallback(() => {
    const target = confirmPendingTabChange();
    if (target) {
      setActiveTab(target);
    }
  }, [confirmPendingTabChange, setActiveTab]);

  const handleViewportRef = React.useCallback(
    (el: HTMLDivElement | null) => {
      localViewportRef.current = el;
      setSettingsScrollElement(el);
    },
    [setSettingsScrollElement],
  );

  // 搜索跳转命中后，若目标分区异步加载完才撑开高度（如 DocumentProcessingTab -> OcrSettingsSection），
  // 首次 scrollIntoView 可能被夹在旧内容底部。监听内容包装器尺寸增长，在用户未手动滚走前把
  // 当前 .settings-search-hit 重新滚入视口中央。
  React.useEffect(() => {
    const contentWrap = contentWrapRef.current;
    const viewport = localViewportRef.current;
    if (!contentWrap || !viewport || typeof ResizeObserver === 'undefined') return;

    let userInteracted = false;
    let lastHit: HTMLElement | null = null;
    let lastHeight = contentWrap.getBoundingClientRect().height;

    const markUserInteracted = () => {
      userInteracted = true;
    };
    viewport.addEventListener('wheel', markUserInteracted, { passive: true });
    viewport.addEventListener('touchstart', markUserInteracted, { passive: true });
    viewport.addEventListener('pointerdown', markUserInteracted, { passive: true });

    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const box = entry?.borderBoxSize?.[0] ?? entry?.contentBoxSize?.[0];
      const nextHeight = box ? box.blockSize : (entry?.contentRect.height ?? contentWrap.getBoundingClientRect().height);
      const grew = nextHeight > lastHeight + 1;
      lastHeight = nextHeight;

      const hit = contentWrap.querySelector<HTMLElement>('.settings-search-hit');
      if (!hit) {
        lastHit = null;
        return;
      }
      if (hit !== lastHit) {
        lastHit = hit;
        userInteracted = false;
      }
      if (userInteracted || !grew) return;

      viewport.style.overflowY = 'auto';
      const vpRect = viewport.getBoundingClientRect();
      const hitRect = hit.getBoundingClientRect();
      if (
        vpRect.height > 0 &&
        (hitRect.top < vpRect.top ||
          hitRect.bottom > vpRect.bottom ||
          hitRect.top > vpRect.top + vpRect.height * 0.65)
      ) {
        hit.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
    });

    observer.observe(contentWrap);
    return () => {
      observer.disconnect();
      viewport.removeEventListener('wheel', markUserInteracted);
      viewport.removeEventListener('touchstart', markUserInteracted);
      viewport.removeEventListener('pointerdown', markUserInteracted);
    };
  }, [activeTab, mobilePageMode]);

  const renderActiveSection = (placement: SettingsSectionPlacement) => {
    if (!activeSectionEntry || (activeSectionEntry.value.placement ?? 'main') !== placement) return null;
    return <SectionContent entry={activeSectionEntry} getProps={sectionProps} isMobile={isMobile} t={t} />;
  };
  const contentMaxWidthClass = WIDE_SETTINGS_TABS.has(activeTab) ? 'max-w-[68rem]' : 'max-w-[52rem]';

  return (
    <div
      id="settings-main-content"
      className={cn(
        'flex-1 min-w-0 h-full flex flex-col overflow-hidden max-w-full relative bg-[color:var(--shell-workspace-panel)] [container-type:inline-size]',
        mobilePageMode && 'settings-mobile-sheet-body text-foreground'
      )}
      data-slot={mobilePageMode ? 'mobile-settings-page-content' : undefined}
    >
        {activeCategory && !(mobilePageMode && mobileVendorDetailOpen) && (
          <div className="shrink-0 min-w-0 max-w-full px-4 pt-2 [@container_(min-width:520px)]:px-5 [@container_(min-width:520px)]:pt-3 [@container_(min-width:720px)]:px-8">
            <div className={cn('mx-auto w-full min-w-0', contentMaxWidthClass)}>
              <SettingsCategoryHeader
                category={activeCategory}
                activeTab={activeTab}
                onTabChange={handleCategoryTabChange}
                idPrefix={settingsNavigationId}
                compact={mobilePageMode || isSmallScreen}
              />
            </div>
          </div>
        )}
        <CustomScrollArea
          className="min-h-0 flex-1 w-full min-w-0 max-w-full"
          // OverlayScrollbars 会把 viewport 的 padding 强制写成 0，水平内边距必须放在内层。
          // viewportRef：虚拟化列表（SettingsVirtualList / ShortcutSettings）需要真实滚动元素。
          viewportRef={handleViewportRef}
          trackOffsetTop={16}
          trackOffsetBottom={16}
          trackOffsetRight={0}
          viewportClassName={cn('settings-scroll-viewport outline-none', mobilePageMode && 'settings-mobile-sheet-scroll-viewport')}
          viewportProps={{
            tabIndex: 0,
          }}
          style={{ textAlign: 'left' }}
        >
          <div
            ref={contentWrapRef}
            className={cn(
              'w-full min-w-0 max-w-full',
              mobilePageMode
                ? 'px-5 pb-[calc(1.25rem+var(--mobile-safe-area-bottom,0px))] pt-4'
                : 'px-4 pb-6 pt-3 [@container_(min-width:520px)]:px-5 [@container_(min-width:520px)]:pb-7 [@container_(min-width:520px)]:pt-5 [@container_(min-width:720px)]:px-8',
              effectiveMobilePanelMode && !mobilePageMode && 'px-4 py-3 pb-[calc(1rem+var(--mobile-safe-area-bottom,env(safe-area-inset-bottom,0px)))]',
            )}
          >
          {/* 分区切换：左右对称进出，替代原先只有入场的整树重挂载 */}
          <ShellViewSwitch viewKey={activeTab} fullHeight={false} className={cn('mx-auto w-full min-w-0', contentMaxWidthClass)}>
            <React.Suspense fallback={<SettingsTabFallback />}>
            <div
              ref={handlePanelRef}
              className="min-w-0 max-w-full space-y-6"
              id={`${settingsNavigationId}-panel`}
              role={activeCategory && !(mobilePageMode && mobileVendorDetailOpen) ? 'tabpanel' : undefined}
              aria-labelledby={activeCategory && !(mobilePageMode && mobileVendorDetailOpen) ? `${settingsNavigationId}-tab-${activeTab}` : undefined}
              tabIndex={0}
            >
        {/* API配置管理 */}
        {renderActiveSection('before-preview')}

        {/* MCP 预览：桌面及 Workbench 嵌入态用 DsDialog；独立移动端由三屏右滑面板承载（见 SettingsMobileRightPanel） */}
        {!effectiveMobilePanelMode && (
          <DsDialog open={mcpPreview.open} onOpenChange={(open) => { if (!open) handleClosePreview(); }} maxWidth="max-w-[min(calc(100vw-2rem),48rem)]">
            <DsDialogHeader>
              <DsDialogTitle>{mcpPreview.serverName || t('settings:mcp.preview.default_title')}</DsDialogTitle>
              <DsDialogDescription>{t('settings:mcp.preview.description')}</DsDialogDescription>
              {mcpPreview.serverId && (
                <div className="mt-1 text-xs text-muted-foreground break-all">{t('settings:mcp.preview.id_label')}：{mcpPreview.serverId}</div>
              )}
            </DsDialogHeader>
            <DsDialogBody overlayScroll className="py-6" onWheel={(event) => event.stopPropagation()}>
              <SettingsMcpPreviewBody preview={mcpPreview} stripMcpPrefix={stripMcpPrefix} t={t} />
            </DsDialogBody>
            <DsDialogFooter>
              <DsButton variant="outline" size="sm" onClick={handleClosePreview}>{t('common:close')}</DsButton>
            </DsDialogFooter>
          </DsDialog>
        )}
        {/* 注册分区：保留其与全局 MCP 弹窗之间的原有位置 */}
        {renderActiveSection('main')}
        {/* MCP 工具编辑模态 */}
        {renderMcpToolEditor()}
        {/* MCP 全局安全策略模态 - 独立移动端通过右侧滑动面板渲染 */}
        <SettingsMcpPolicyDialog
          open={mcpPolicyModal.open}
          isSmallScreen={effectiveMobilePanelMode}
          policy={mcpPolicyModal}
          setPolicy={setMcpPolicyModal}
          invoke={invoke}
          setConfig={setConfig}
          t={t}
        />
        {/* 原快捷键 / 关于页位于全局编辑模态之后 */}
        {renderActiveSection('after-modals')}
        <DsAlertDialog
          open={pendingTabChange !== null}
          onOpenChange={(open) => {
            if (!open) cancelPendingTabChange();
          }}
          title={t('workbench:settings.unsavedTabGuard.title', {
            defaultValue: '有未保存的更改，确定要切换吗？',
          })}
          description={t('workbench:settings.unsavedTabGuard.desc', {
            defaultValue: '当前设置页还有尚未保存的修改，切换标签页将放弃这些未保存内容。',
          })}
          confirmText={t('workbench:settings.unsavedTabGuard.confirm', {
            defaultValue: '放弃并切换',
          })}
          cancelText={t('workbench:settings.unsavedTabGuard.cancel', {
            defaultValue: '留在此页',
          })}
          confirmVariant="warning"
          onConfirm={handleConfirmPendingTabChange}
        />
            </div>
            </React.Suspense>
          </ShellViewSwitch>
          </div>
        </CustomScrollArea>
    </div>
  );
}
