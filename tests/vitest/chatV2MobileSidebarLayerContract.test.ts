import { describe, expect, it } from 'vitest';
import { readAppShellSource } from '@/app/__tests__/appShellSources';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('chat v2 mobile sidebar layer contract', () => {
  const appSource = readAppShellSource();
  const shellCssSource = readFileSync(resolve(process.cwd(), 'src/shared/styles/app.css'), 'utf-8');
  const chatPageSource = readFileSync(resolve(process.cwd(), 'src/features/chat/pages/ChatV2Page.tsx'), 'utf-8');
  const mobileLayoutSource = readFileSync(resolve(process.cwd(), 'src/components/layout/MobileSlidingLayout.tsx'), 'utf-8');
  const responsiveUtilitiesSource = readFileSync(resolve(process.cwd(), 'src/styles/responsive-utilities.css'), 'utf-8');
  const layoutHookSource = readFileSync(resolve(process.cwd(), 'src/features/chat/pages/useChatPageLayout.tsx'), 'utf-8');
  const mobileHeaderSource = readFileSync(resolve(process.cwd(), 'src/components/layout/UnifiedMobileHeader.tsx'), 'utf-8');
  const sessionSidebarSource = readFileSync(resolve(process.cwd(), 'src/features/chat/pages/SessionSidebarContent.tsx'), 'utf-8');

  it('keeps the occupying mobile header in the sliding main pane so it travels with the page', () => {
    expect(chatPageSource).toContain('viewMode, sessionSheetOpen, t, sessionCount: sessions.length,');
    expect(layoutHookSource).toContain('const isMinimalChatHeader = viewMode !== \'browser\' && isEmptyNewChat;');
    expect(layoutHookSource).toContain('title: isMinimalChatHeader ? undefined : headerTitle,');
    expect(layoutHookSource).toContain('isMinimalChatHeader\n        ? homepageNewChatAction');
    expect(layoutHookSource).toContain('sessionNewChatAction');
    expect(layoutHookSource).toContain('data-mobile-floating-menu-button');
    expect(layoutHookSource).not.toContain('DotsThreeVertical');
    expect(layoutHookSource).not.toContain('open_session_settings');
    expect(layoutHookSource).not.toContain('floatingMenuButton: isMinimalChatHeader');
    expect(layoutHookSource).not.toContain('floatingMenuButton: isMinimalChatHeader');
    expect(mobileLayoutSource).toContain('MobileInFlowHeader');
    expect(mobileHeaderSource).toContain('className="relative shrink-0"');
    expect(appSource).toContain('MobileHeaderNavProvider');
    expect(appSource).not.toContain('<UnifiedMobileHeader');
    // The mobile header moves with the pane. Only the fixed native Windows
    // titlebar reserves space in compact mode, even while the drawer hides the header.
    expect(appSource).toContain('const windowsFrame = isWindows() && !isWebUiShell();');
    expect(appSource).toContain('const showTitlebar = !workbenchActive && (!isSmallScreen || windowsFrame);');
    expect(appSource).toContain('paddingTop: showTitlebar ? `${shellTitlebarOccupiedHeight}px` : 0');
    expect(shellCssSource).not.toMatch(/\.desktop-shell-workspace\b[^{}]*\{[^{}]*padding-top:\s*0(?:px)?\s*!important/);
    expect(layoutHookSource).toContain(': () => setSessionSheetOpen(true)');
    expect(mobileHeaderSource).not.toContain('coveredByDrawer');
    expect(mobileHeaderSource).not.toContain('ctx?.drawerOpen');
    expect(mobileHeaderSource).toContain('mobile-shell-header');
    expect(mobileHeaderSource).toContain('data-mobile-shell="header"');
    expect(responsiveUtilitiesSource).toMatch(/\[data-mobile-shell='header'\]\s*\{[^}]*background:\s*transparent !important;/);
    expect(mobileHeaderSource).toContain('<MobileProgressiveBlurBar position="top" />');
    expect(responsiveUtilitiesSource).not.toContain('[data-mobile-sliding-main]');
  });

  it('pins the app launcher at the drawer bottom instead of the scroll list', () => {
    expect(mobileLayoutSource).toContain('data-mobile-unified-drawer');
    expect(mobileLayoutSource).toContain('MobileUnifiedDrawerProvider');
    expect(mobileLayoutSource).toContain('sidebarFixedContent?: ReactNode');
    expect(mobileLayoutSource).toContain('data-mobile-drawer-fixed');
    expect(mobileLayoutSource).toContain('data-mobile-drawer-page');
    // 抽屉顶部 chrome 承载品牌行（设置入口合并至底部 4×2 等宽 Dock）
    const chromeBlock = mobileLayoutSource.match(/data-mobile-drawer-chrome[\s\S]*?<CustomScrollArea/)?.[0] ?? '';
    expect(chromeBlock).toContain('drawerHeader ?? DEFAULT_DRAWER_BRAND');
    // 4×2 悬浮应用 Dock 钉在抽屉底缘（滚动区之外的 shrink-0 兄弟节点），不随列表滚动
    const launcherBlock = mobileLayoutSource.match(/data-mobile-drawer-launcher[\s\S]*?<\/div>\s*<\/div>/)?.[0] ?? '';
    expect(launcherBlock).toContain('MobileSidebarNavigation');
    expect(launcherBlock).toContain('includeSettingsTile');
    expect(mobileLayoutSource.indexOf('data-mobile-drawer-launcher')).toBeGreaterThan(
      mobileLayoutSource.indexOf('</CustomScrollArea>'),
    );
    // 滚动列表内部不再渲染导航
    const scrollBlock = mobileLayoutSource.match(/<CustomScrollArea[\s\S]*?<\/CustomScrollArea>/)?.[0] ?? '';
    expect(scrollBlock).not.toContain('MobileSidebarNavigation');
    expect(mobileLayoutSource).not.toContain("position: 'fixed'");
    expect(mobileLayoutSource).not.toContain('overlayViewport');
    // 左抽屉状态仅向 MobileHeaderContext 报告供全局悬浮层（如番茄钟）让位，且卸载/关闭时必定清零；
    // UnifiedMobileHeader 本身保持文档流内渲染，不消费 ctx?.drawerOpen（见上方断言）。
    expect(mobileLayoutSource).toContain('shouldReportDrawerOpen');
    expect(mobileLayoutSource).toContain('setMobileDrawerOpen(false)');
  });

  it('gives the mobile session drawer its own navigation surface and depth boundary', () => {
    const mobileDrawerStyleBlock = responsiveUtilitiesSource.match(
      /\[data-mobile-unified-drawer\]\s*\{[\s\S]*?\n\s*\}/,
    )?.[0] ?? '';

    expect(mobileLayoutSource).toContain('bg-[color:var(--shell-navigation-surface)]');
    expect(mobileLayoutSource).toContain('text-[color:var(--shell-navigation-foreground)]');
    expect(mobileLayoutSource).toContain('bg-[color:var(--shell-workspace-panel)]');
    expect(mobileLayoutSource).toContain('DEFAULT_DRAWER_BRAND');
    expect(mobileDrawerStyleBlock).toContain('background: var(--shell-navigation-surface) !important;');
    expect(mobileDrawerStyleBlock).toContain('border-right: 1px solid var(--shell-navigation-border) !important;');
    expect(mobileDrawerStyleBlock).toContain('box-shadow: 8px 0 24px -18px hsl(var(--shadow-base) / 48%) !important;');
    expect(mobileDrawerStyleBlock).not.toContain('background: hsl(var(--background)) !important;');
    expect(mobileDrawerStyleBlock).not.toContain('box-shadow: none !important;');
  });

  it('keeps the mobile session drawer controls pinned above its scrollable content', () => {
    expect(sessionSidebarSource).toContain('data-mobile-sidebar-fixed-region="top"');
    expect(sessionSidebarSource).toContain("mobileDrawerHeader?: 'inline' | 'fixed'");
    expect(sessionSidebarSource).not.toContain('sticky top-0 z-10');
    expect(sessionSidebarSource).toContain('bg-[color:var(--shell-navigation-surface)]');
    expect(chatPageSource).toContain('drawerHeader={renderSessionSidebarHeader()}');
    expect(chatPageSource).toContain("mobileDrawerHeader: 'fixed'");
    expect(chatPageSource).not.toContain('showSettingsFooter');
    expect(sessionSidebarSource).not.toContain('MobileSidebarNavigation');
    expect(sessionSidebarSource).not.toContain("aria-label={t('common:close')}");
    expect(sessionSidebarSource).not.toContain('<Plus size={17} weight="regular" />');
    expect(mobileLayoutSource).toContain('data-mobile-drawer-chrome');
    expect(mobileLayoutSource).toContain('includeSettingsTile');
    expect(mobileLayoutSource).toContain('showContentOverlay = true');
    expect(mobileLayoutSource).toContain('drawerHeader ?? DEFAULT_DRAWER_BRAND');
    expect(mobileLayoutSource).not.toContain('showSettingsFooter &&');
  });
});
