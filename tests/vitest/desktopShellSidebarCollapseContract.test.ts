import { describe, expect, it } from 'vitest';
import { readAppShellSource } from '@/app/__tests__/appShellSources';
import { readOfficialShellEntries, shellViewsWhere } from '@/app/__tests__/officialShellEntries';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('desktop shell sidebar collapse contract', () => {
  const appSource = readAppShellSource();
  const appCssSource = readFileSync(resolve(process.cwd(), 'src/shared/styles/app.css'), 'utf-8');
  const settingsSource = readFileSync(resolve(process.cwd(), 'src/features/settings/components/Settings.tsx'), 'utf-8');
  const settingsCssSource = readFileSync(resolve(process.cwd(), 'src/features/settings/styles/settings.css'), 'utf-8');
  const sidebarSource = readFileSync(resolve(process.cwd(), 'src/components/ModernSidebar.tsx'), 'utf-8');
  const desktopShellIconsSource = readFileSync(resolve(process.cwd(), 'src/app/shell/DesktopShellIcons.tsx'), 'utf-8');

  it('reads the shared left-panel collapsed state when computing desktop shell navigation width', () => {
    expect(appSource).toContain("const leftPanelCollapsed = useUIStore((state) => state.leftPanelCollapsed);");
    expect(appSource).toContain("const desktopNavigationWidth = workbenchActive");
    expect(appSource).toContain(": !isSmallScreen && leftPanelCollapsed ? 0 : desktopSidebarPresentationWidth;");
    expect(appSource).not.toContain("currentView !== 'settings' && leftPanelCollapsed ? 0 : shellSidebarWidth");
    expect(appSource).toContain("'--shell-navigation-width': `${desktopNavigationWidth}px`");
    // Windows 窄窗保留窗控，但主侧栏和拖动柄只属于经典桌面的宽布局。
    expect(appSource).toMatch(/\{!isSmallScreen && !workbenchActive \? \(\s*<div\s+className="desktop-shell-sidebar-track t-resize"/);
    expect(appSource).toMatch(/\{!isSmallScreen && !workbenchActive && !leftPanelCollapsed \? \(\s*<DesktopSidebarResizeHandle/);
    expect(appSource).not.toContain('desktop-shell-titlebar--workbench-chrome');
    expect(appSource).toContain("width: 'var(--shell-navigation-width)'");
    expect(appCssSource).toContain('.desktop-shell-sidebar-track');
    expect(appCssSource).toContain('transform: translateX(var(--shell-sidebar-translate-x));');
  });

  it('initializes view state before sidebar layout without a cross-module currentView TDZ', () => {
    const entrySource = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
    const layoutSource = readFileSync(resolve(process.cwd(), 'src/app/shell/useDesktopSidebarLayout.ts'), 'utf-8');
    const currentViewIndex = entrySource.indexOf('} = useAppViewState({ isSmallScreen, isDemoShell, workbenchActive });');
    const desktopNavigationWidthIndex = entrySource.indexOf('const layout = useDesktopSidebarLayout({ isSmallScreen, workbenchActive, topbarTopMargin, t });');

    expect(currentViewIndex).toBeGreaterThanOrEqual(0);
    expect(desktopNavigationWidthIndex).toBeGreaterThan(currentViewIndex);
    expect(appSource).toContain("const [currentView, setCurrentViewRaw] = useState<CurrentView>(() => resolveInitialViewFromShortcut());");
    expect(layoutSource).toContain('const desktopNavigationWidth = workbenchActive');
    expect(layoutSource).not.toMatch(/\bcurrentView\b/);
  });

  it('adds a titlebar leading inset when the desktop sidebar is fully collapsed so the header content does not overlap the floating controls', () => {
    expect(appSource).toContain('const desktopTitlebarLeadingInset = !isSmallScreen && leftPanelCollapsed');
    expect(appSource).not.toContain("const desktopTitlebarLeadingInset = !isSmallScreen && currentView !== 'settings' && leftPanelCollapsed");
    expect(appSource).toContain("style={{ paddingLeft: `${20 + desktopTitlebarLeadingInset}px` }}");
    expect(appCssSource).toContain('transition: padding-left var(--resize-dur) var(--resize-ease)');
  });

  it('keeps the collapse affordance alive as a fixed titlebar accessory instead of letting it disappear with the sidebar column', () => {
    // 顶部控制组现挂载在固定的 desktop-shell-sidebar-top-accessory 锚点，
    // 不再区分 expanded/collapsed 两套浮动 accessory 内容
    expect(appSource).toContain('const desktopFloatingAccessoryOffset = isMacOS() ? DESKTOP_SHELL.macTrafficLightsSpacer + 16 : 16;');
    expect(appSource).toContain('const desktopCollapsedLeadingWidth =');
    expect(appSource).toContain('desktopHeaderIconButtonSize * desktopCollapsedControlCount');
    expect(appSource).not.toContain('shouldUseDesktopFloatingAccessory');
    expect(appSource).not.toContain('desktopSidebarExpandedAccessoryContent');
    expect(appSource).not.toContain('desktopSidebarCollapsedAccessoryContent');
    expect(appSource).toContain('const desktopSidebarTopAccessoryContent = (');
    expect(appSource).toContain('<DesktopSidebarAccessory');
    expect(appSource).toContain('className="desktop-shell-sidebar-top-accessory"');
    expect(appSource).toContain('left: `${desktopFloatingAccessoryOffset}px`');
    expect(appSource).toContain('pointer-events-auto inline-flex h-full items-center');
    expect(appSource).toContain('{shouldShowDesktopHeaderNavControls ? desktopHeaderNavControls : null}');
    expect(appSource).not.toContain('{leftPanelCollapsed && shouldShowDesktopHeaderNavControls ? desktopHeaderNavControls : null}');
    expect(appSource).not.toContain('{!leftPanelCollapsed && shouldShowDesktopHeaderNavControls ? desktopHeaderNavControls : null}');
    expect(appSource).toContain('requestChatNewSession();');
  });

  it('uses a plain frame icon when collapsed and a left-rail frame icon when expanded', () => {
    expect(appSource).toContain("import { SidebarFrameIcon, SidebarFrameWithLeftRailIcon } from './app/shell/DesktopShellIcons';");
    expect(desktopShellIconsSource).toContain('export function SidebarFrameIcon');
    expect(desktopShellIconsSource).toContain('export function SidebarFrameWithLeftRailIcon');
    expect(appSource).toContain('collapsed ? <SidebarFrameIcon /> : <SidebarFrameWithLeftRailIcon />');
    const plainFrameIconSource = desktopShellIconsSource.slice(
      desktopShellIconsSource.indexOf('export function SidebarFrameIcon'),
      desktopShellIconsSource.indexOf('export function SidebarFrameWithLeftRailIcon')
    );
    const leftRailFrameIconSource = desktopShellIconsSource.slice(
      desktopShellIconsSource.indexOf('export function SidebarFrameWithLeftRailIcon')
    );
    expect(plainFrameIconSource).toContain("className = 'size-[18px]'");
    expect(plainFrameIconSource).toContain('<rect x="4" y="5" width="16" height="14" rx="2" />');
    expect(leftRailFrameIconSource).toContain("className = 'size-[18px]'");
    expect(leftRailFrameIconSource).toContain('<path d="M9 5v14" />');
    expect(appSource).not.toContain('PanelLeftOpen');
    expect(appSource).not.toContain('PanelLeftClose');
    expect(appSource).not.toContain('<SidebarDockIcon />');
  });

  it('clips and animates the titlebar navigation cell with the same sidebar width rhythm as the body column', () => {
    expect(appSource).toContain(
      "'desktop-shell-header-cell desktop-shell-header-cell--nav relative z-10 flex min-w-0 shrink-0 items-center justify-end overflow-hidden'"
    );
    expect(appSource).not.toContain('desktop-shell-header-cell--nav relative z-10 flex min-w-0 shrink-0 items-center justify-end overflow-hidden transition-');
    expect(appSource).toContain("leftPanelCollapsed ? 'px-0' : 'px-4'");
    expect(appSource).toContain("width: 'var(--shell-navigation-width)'");
    expect(appCssSource).toContain('width var(--resize-dur) var(--resize-ease)');
  });

  it('keeps the fixed top accessory static while the motion surface owns the sidebar rhythm', () => {
    // 顶部控制组固定在标题栏锚点上（transition: none），滑动动画全部由
    // desktop-shell-sidebar-motion-surface 以统一的 resize 节奏承担
    expect(appCssSource).toContain('.desktop-shell-sidebar-top-accessory');
    expect(appCssSource).toContain('transition: none !important;');
    expect(appCssSource).not.toContain('.desktop-shell-sidebar-expanded-accessory');
    expect(appCssSource).toContain('.desktop-shell-sidebar-motion-surface');
    expect(appCssSource).toContain('transform var(--resize-dur) var(--resize-ease)');
  });

  it('renders the active desktop shell sidebar for every desktop route so width transitions can animate', async () => {
    expect(appSource).toContain("const desktopShellSidebarKind = activeShell?.sidebarKind ?? 'main';");
    const { views } = await readOfficialShellEntries();
    expect(shellViewsWhere(views, (shell) => shell.sidebarKind === 'settings')).toEqual(['settings']);
    expect(shellViewsWhere(views, (shell) => shell.sidebarKind === 'todo')).toEqual(['todo']);
    expect(shellViewsWhere(views, (shell) => shell.sidebarKind === 'desktop-page')).toEqual(['learning-hub']);
    expect(shellViewsWhere(views, (shell) => (shell.sidebarKind ?? 'main') !== 'main')).toEqual(['learning-hub', 'settings', 'todo']);
    // 侧栏按类型分层常驻（DesktopShellSidebarLayers），路由只决定哪一层可见，
    // 因此桌面外壳对所有路由都渲染同一个轨道，而不是按路由换整棵子树。
    expect(appSource).toContain('const desktopShellSidebarLayers = useMemo(() => [');
    expect(appSource).toContain("['main', sidebarElement],");
    expect(appSource).toContain("['settings', settingsShellSidebarElement],");
    expect(appSource).toContain("['todo', todoShellSidebarElement],");
    expect(appSource).toContain("['desktop-page', desktopPageShellSidebarElement],");
    expect(appSource).toContain('{!isSmallScreen && !workbenchActive ? (');
    expect(appSource).not.toContain("{!isSmallScreen && currentView !== 'settings' ? (");
    expect(appSource).toContain('className="desktop-shell-sidebar-track t-resize"');
    expect(appSource).toContain('className="desktop-shell-sidebar-motion-surface"');
    expect(appSource).toContain("style={{ width: 'var(--shell-navigation-width)' }}");
    expect(appSource).toContain('<DesktopSidebarResizeHandle');
    expect(appSource).toContain('{!isSmallScreen && !workbenchActive && !leftPanelCollapsed ? (');
    expect(appSource).toContain('<DesktopShellSidebarLayers');
    expect(appSource).toContain('activeKind={desktopShellSidebarKind}');
    expect(appSource).toContain('layers={desktopShellSidebarLayers}');
  });

  it('lets the sidebar render as a fill-content shell so the outer app column owns the collapse animation', () => {
    expect(sidebarSource).not.toContain("'overflow-hidden transition-[width] duration-200 ease-[cubic-bezier(0.25,0.1,0.25,1)]'");
    expect(sidebarSource).not.toContain("sidebarCollapsed ? 'w-0' : 'w-[var(--shell-navigation-width)]'");
    // 侧栏外壳（fill-content）已由 ModernSidebar 上移到 App.tsx 的 desktopShellSidebarElement 容器
    expect(appSource).toMatch(
      /className="sidebar-shell-surface font-sidebar-study-ui[^"]*\bflex\b[^"]*\bh-full\b[^"]*\bmin-h-0\b[^"]*\bw-full\b[^"]*\bmin-w-0\b[^"]*\bflex-col\b[^"]*\boverflow-hidden\b/
    );
  });

  it('rounds the visible desktop workspace edge across the fixed titlebar and body', () => {
    // 侧栏折叠滑出期间（desktopSidebarMotionWidth 非空）左侧表面保持可见，
    // 避免 360ms 位移动画中露出底色
    expect(appSource).toContain(
      'const isDesktopSidebarSurfaceVisible =\n'
      + '    !isSmallScreen\n'
      + '    && !workbenchActive\n'
      + '    && (!leftPanelCollapsed || desktopSidebarMotionWidth !== null);'
    );
    expect(appSource).toContain('data-sidebar-visible={isDesktopSidebarSurfaceVisible ? \'true\' : \'false\'}');
    expect(appCssSource).toContain('--shell-workspace-edge-radius: 24px;');
    expect(appCssSource).toMatch(/\[data-shell-role="app-shell"\]\[data-sidebar-visible="true"\]\s*\{[\s\S]*background:\s*var\(--shell-navigation-surface\);/);
    // 独立的 sidebar-titlebar-surface 层已移除：标题栏自身用渐变直接铺出左列导航面
    expect(appCssSource).not.toContain('.desktop-shell-sidebar-titlebar-surface');
    expect(appCssSource).toMatch(/\.desktop-shell-titlebar\[data-sidebar-visible="true"\]\s*\{[\s\S]*?var\(--shell-navigation-surface\) 0,/);
    expect(appCssSource).toMatch(/\.desktop-shell-workspace\[data-sidebar-visible="true"\]\s*\{[\s\S]*overflow:\s*hidden;/);
    expect(appCssSource).toContain('background: var(--shell-workspace-panel);');
  });

  it('renders the settings custom left rail in the global desktop shell nav slot', async () => {
    expect(appSource).toContain("import { SettingsShellSidebar } from '@/features/settings/components/SettingsShellSidebar';");
    expect(appSource).toContain('const settingsShellSidebarElement = useMemo(() => (');
    expect(appSource).toContain('<SettingsShellSidebar');
    expect(appSource).toContain('globalLeftPanelCollapsed={leftPanelCollapsed}');
    expect(appSource).toContain("onBack={() => setCurrentView('chat-v2')}");
    expect(appSource).toContain("const desktopShellSidebarKind = activeShell?.sidebarKind ?? 'main';");
    const { views } = await readOfficialShellEntries();
    expect(views.get('settings')?.shell?.sidebarKind).toBe('settings');
    expect(appSource).toContain("['settings', settingsShellSidebarElement],");
  });

  it('keeps desktop settings content inside the shared workspace boundary instead of drawing its own shell', () => {
    // 桌面左栏由 App 的 desktopShellSidebarElement 承载；Settings 本体不再渲染任何自有侧栏
    // （移动端分区导航为 chip rail），因此不应再引入 SettingsShellSidebar
    expect(settingsSource).not.toContain("import { SettingsShellSidebar } from './SettingsShellSidebar';");
    expect(settingsSource).toContain("import { settingsNavigation } from '@/ui-plugins/official/settings/navigation';");
    expect(settingsSource).toContain("import { useSettingsShellStore } from '@/stores/settingsShellStore';");
    expect(settingsSource).not.toContain("const isDesktopSettingsSidebarVisible = !isSmallScreen && !globalLeftPanelCollapsed;");
    expect(settingsSource).not.toContain("settings-main-pane study-shell-pane study-shell-pane--flush-top");
    expect(settingsSource).not.toContain("data-sidebar-visible={!sheetMode && isDesktopSettingsSidebarVisible ? 'true' : 'false'}");
    expect(settingsCssSource).not.toContain('.settings-main-pane[data-sidebar-visible="true"]');
    expect(settingsCssSource).not.toMatch(/\.settings\s*\{[\s\S]*background:\s*var\(--shell-navigation-surface\);/);

    const desktopLayoutSource = settingsSource.slice(settingsSource.indexOf('// ===== 桌面端布局 ====='));
    expect(desktopLayoutSource).not.toContain('<MacTopSafeDragZone');
    expect(desktopLayoutSource).not.toContain('{renderSettingsSidebar()}');
    expect(desktopLayoutSource).toContain('{renderSettingsMainContent()}');
  });
});
