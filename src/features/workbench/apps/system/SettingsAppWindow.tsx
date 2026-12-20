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
import { setWindowDirty } from '../../core/windowCloseGuard';
import { useWindowStore } from '../../core/windowStore';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isEditableTarget } from '../../core/shortcuts';
import { WbSysFade, WorkbenchSidebarLayout, WbSysSkeleton } from './SystemWindowShared';
import { useWbSysSize } from './useWbSysSize';
import './SettingsAppWindow.css';

const WorkbenchSettings = React.lazy(() =>
  import('@/features/settings/components/Settings').then((m) => ({ default: m.WorkbenchSettings })),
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

const SETTINGS_DEFAULT_WIDTH = 1020;
const SETTINGS_VIEWPORT_GUTTER = 16;

const SettingsAppWindow: React.FC<AppWindowProps> = ({
  windowId,
  onTitleChange,
  requestClose,
  renderThrottleMs: _renderThrottleMs = 0,
}) => {
  const { t } = useTranslation(['workbench', 'settings', 'common']);
  const { ref, sizeClass } = useWbSysSize();
  const sectionEntries = useSlot<SettingsSection>('settings.sections');
  const updateDraftStatus = React.useCallback((dirty: boolean) => setWindowDirty(windowId, dirty), [windowId]);
  const activeTab = useSettingsShellStore((state) => state.activeTab);
  const activeBreadcrumb = useMemo(
    () => resolveSettingsBreadcrumbLabel(sectionEntries, activeTab, t, { isMobile: false }),
    [sectionEntries, activeTab, t],
  );

  useEffect(() => {
    const baseTitle = t('workbench:apps.settings');
    onTitleChange(activeBreadcrumb ? `${baseTitle} / ${activeBreadcrumb}` : baseTitle);
  }, [activeBreadcrumb, onTitleChange, t]);

  // 768px–1040px 桌面视口防溢出：当设置窗口处于 floating 态（含从 maximized 还原但无历史
  // restoreFrame 时回退到 defaultFrame 1020px，或视口缩窄后 x + w 超出视口右缘），将窗宽钳制到
  // 视口内（calc(100vw - 16px) / availW - 16px），避免右侧控件被推出屏幕外裁切。
  const clampFloatingWindowBounds = React.useCallback(() => {
    const host = ref.current;
    if (!host || typeof window === 'undefined') return;
    const shell = host.closest<HTMLElement>('[data-wb-window]');
    if (!shell) return;
    if (
      shell.classList.contains('wb-shell-dragging') ||
      shell.classList.contains('wb-shell-resizing')
    ) {
      return;
    }

    const state = useWindowStore.getState();
    const win = state.windows[windowId];
    if (!win) return;

    if (win.displayMode !== 'floating') {
      if (shell.style.maxWidth) {
        shell.style.maxWidth = '';
      }
      return;
    }

    shell.style.maxWidth = `calc(100vw - ${SETTINGS_VIEWPORT_GUTTER}px)`;

    const workArea = host.closest<HTMLElement>('[data-wb-desktop]');
    const widthCandidates = [
      window.innerWidth,
      workArea?.clientWidth ?? 0,
      state.desktopSize.w,
    ].filter((n) => Number.isFinite(n) && n > 0);
    if (widthCandidates.length === 0) return;

    const availW = Math.min(...widthCandidates);
    if (availW >= SETTINGS_DEFAULT_WIDTH + SETTINGS_VIEWPORT_GUTTER * 2) return;

    const maxAllowedW = Math.max(320, availW - SETTINGS_VIEWPORT_GUTTER);
    const renderedW = shell.offsetWidth || win.frame.w;
    const nextW = Math.min(win.frame.w, maxAllowedW);
    const halfGutter = Math.floor(SETTINGS_VIEWPORT_GUTTER / 2);
    const domOverflows = renderedW > maxAllowedW + 1;
    const effectiveW = domOverflows ? Math.min(renderedW, maxAllowedW) : nextW;
    const maxLeft = Math.max(0, availW - effectiveW - halfGutter);
    const minLeft = Math.min(halfGutter, maxLeft);
    const frameOverflowsRight = win.frame.x + effectiveW > availW - halfGutter || win.frame.x < 0;
    const nextX = frameOverflowsRight
      ? Math.round(Math.min(Math.max(win.frame.x, minLeft), maxLeft))
      : win.frame.x;

    if (nextW !== win.frame.w || nextX !== win.frame.x) {
      state.moveWindow(windowId, {
        ...win.frame,
        x: nextX,
        w: nextW,
      });
    }
    if (domOverflows || frameOverflowsRight) {
      shell.style.width = `${effectiveW}px`;
      shell.style.left = `${nextX}px`;
    }
  }, [ref, windowId]);

  useEffect(() => {
    const host = ref.current;
    if (!host || typeof window === 'undefined') return undefined;
    const initialShell = host.closest<HTMLElement>('[data-wb-window]');

    clampFloatingWindowBounds();
    const rafId = window.requestAnimationFrame(clampFloatingWindowBounds);
    const unsubscribe = useWindowStore.subscribe((state, prev) => {
      if (
        state.desktopSize !== prev.desktopSize ||
        state.windows[windowId]?.displayMode !== prev.windows[windowId]?.displayMode ||
        state.windows[windowId]?.frame !== prev.windows[windowId]?.frame
      ) {
        clampFloatingWindowBounds();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      unsubscribe();
      if (initialShell) {
        initialShell.style.maxWidth = '';
      }
    };
  }, [clampFloatingWindowBounds, ref, windowId]);

  useEventRegistry(
    [
      {
        target: 'window' as const,
        type: 'resize',
        listener: clampFloatingWindowBounds,
      },
      ...(typeof window !== 'undefined' && window.visualViewport
        ? [
            {
              target: window.visualViewport,
              type: 'resize',
              listener: clampFloatingWindowBounds,
            },
          ]
        : []),
    ],
    [clampFloatingWindowBounds],
  );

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
          // The focused shortcut editor owns Escape and combinations like Ctrl+F.
          // Let its local key handler run before interpreting them as window actions.
          if (e.target instanceof Element && e.target.closest('[data-shortcut-editor]')) return;

          if (e.key === 'Escape' && !e.defaultPrevented && !isComposingKeyEvent(e)) {
            if (isEditableTarget(e.target)) return;
            const openInnerOverlay = host.querySelector(
              '[data-wb-sys-drawer][data-open="true"], [data-mcp-inline-editor="true"], [data-mcp-quick-actions="true"]',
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
      className="h-full min-h-0 w-full min-w-0 overflow-hidden bg-[var(--wb-window-bg)]"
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
              <div className="absolute inset-0 min-h-0 min-w-0 max-w-full overflow-hidden">
                <WorkbenchSettings onBack={requestClose} onDraftDirtyChange={updateDraftStatus} />
              </div>
            </WorkbenchSidebarLayout>
          </WbSysFade>
        </Suspense>
      </div>
    </div>
  );
};

export default SettingsAppWindow;
