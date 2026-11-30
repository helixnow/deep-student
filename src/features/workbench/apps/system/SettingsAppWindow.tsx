/**
 * SettingsAppWindow — 设置页工作台窗口。
 *
 * 内容区始终渲染真实设置界面；高密度列表由设置模块自身按需加载并虚拟化。
 * ⌘/Ctrl+F：窗口聚焦时把焦点送进侧栏设置搜索框（上千个设置项的快速定位入口）。
 */
import React, { Suspense, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useSlot } from '@/ui-kernel/react';
import type { SettingsSection } from '@/ui-kernel/contracts/settings';
import { resolveSettingsBreadcrumbLabel } from '@/ui-kernel/settingsBreadcrumb';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import type { AppWindowProps } from '../../core/types';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isEditableTarget } from '../../core/shortcuts';
import { WbSysFade, WorkbenchSidebarLayout, WbSysSkeleton } from './SystemWindowShared';
import { useWbSysSize } from './useWbSysSize';
import './SettingsAppWindow.css';

const Settings = React.lazy(() =>
  import('@/features/settings/components/Settings').then((m) => ({ default: m.Settings })),
);
const SettingsShellSidebar = React.lazy(() =>
  import('@/features/settings/components/SettingsShellSidebar').then((m) => ({
    default: m.SettingsShellSidebar,
  })),
);

const SHELL_VAR_RESET = {
  '--shell-titlebar-height': '0px',
  '--shell-layout-gap': '0px',
} as React.CSSProperties;

const SettingsAppWindow: React.FC<AppWindowProps> = ({
  onTitleChange,
  requestClose,
  renderThrottleMs: _renderThrottleMs = 0,
}) => {
  const { t } = useTranslation(['workbench', 'settings', 'common']);
  const { ref, sizeClass } = useWbSysSize();
  const sectionEntries = useSlot<SettingsSection>('settings.sections');
  const activeTab = useSettingsShellStore((state) => state.activeTab);
  const activeBreadcrumb = useMemo(
    () => resolveSettingsBreadcrumbLabel(sectionEntries, activeTab, t, { isMobile: false }),
    [sectionEntries, activeTab, t],
  );

  useEffect(() => {
    const baseTitle = t('workbench:apps.settings');
    onTitleChange(activeBreadcrumb ? `${baseTitle} / ${activeBreadcrumb}` : baseTitle);
  }, [activeBreadcrumb, onTitleChange, t]);

  // ⌘/Ctrl+F → 聚焦侧栏设置搜索；Escape → 关闭设置窗口（有内层弹窗/菜单/抽屉或输入框聚焦时让位）。
  // 门禁：本窗聚焦（data-focused）且事件发生在窗内；capture 阶段消费。
  useEventRegistry(
    [
      {
        target: 'document' as const,
        type: 'keydown',
        options: { capture: true },
        listener: (event) => {
          const e = event as KeyboardEvent;
          const host = ref.current;
          if (!host) return;
          const windowShell = host.closest<HTMLElement>('[data-wb-window]');
          if (windowShell && !windowShell.hasAttribute('data-focused')) return;

          if (e.key === 'Escape' && !e.defaultPrevented && !isComposingKeyEvent(e)) {
            if (isEditableTarget(e.target)) return;
            const openInnerOverlay = host.querySelector(
              '[data-wb-sys-drawer][data-open="true"], [data-mcp-inline-editor="true"]',
            );
            if (openInnerOverlay) return;
            const openPortalOverlay = document.querySelector(
              '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="dialog"][aria-modal="true"]:not([aria-hidden="true"]):not([data-open="false"]), [role="alertdialog"][aria-modal="true"]:not([aria-hidden="true"]):not([data-open="false"]), [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
            );
            if (openPortalOverlay) return;
            e.preventDefault();
            e.stopPropagation();
            void requestClose();
            return;
          }

          if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
          if (e.key.toLowerCase() !== 'f') return;
          const scope = windowShell ?? host;
          const target = e.target as HTMLElement | null;
          if (!target || !scope.contains(target)) return;
          const input = host.querySelector<HTMLInputElement>('[data-settings-search]');
          if (!input) return;
          e.preventDefault();
          e.stopPropagation();
          input.focus();
          input.select();
        },
      },
    ],
    [ref, requestClose],
  );

  return (
    <div
      ref={ref}
      className="h-full min-h-0 w-full min-w-0 overflow-hidden bg-background"
      style={SHELL_VAR_RESET}
      data-wb-sys-app="settings"
      data-wb-settings-host
    >
      <div data-wb-settings-layer>
        <Suspense fallback={<WbSysSkeleton variant="sidebar" />}>
          <WbSysFade>
            <WorkbenchSidebarLayout
              sizeClass={sizeClass}
              navLabel={t('workbench:apps.system.settingsNav')}
              sidebar={
                <SettingsShellSidebar isSmallScreen={false} globalLeftPanelCollapsed={false} />
              }
            >
              <div className="absolute inset-0 min-h-0 min-w-0">
                <Settings onBack={requestClose} embeddedInWorkbench />
              </div>
            </WorkbenchSidebarLayout>
          </WbSysFade>
        </Suspense>
      </div>
    </div>
  );
};

export default SettingsAppWindow;
