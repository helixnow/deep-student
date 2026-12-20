import { describe, expect, it } from 'vitest';
import { readAppShellSource } from '@/app/__tests__/appShellSources';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('app chat header title contract', () => {
  const appSource = readAppShellSource();
  const chromeSource = readFileSync(resolve(process.cwd(), 'src/app/shell/AppShellChrome.tsx'), 'utf-8');
  const sessionManagerSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/core/session/sessionManager.ts'),
    'utf-8'
  );
  const sessionTypesSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/core/session/types.ts'),
    'utf-8'
  );
  const groupManagementSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/hooks/useGroupManagement.ts'),
    'utf-8'
  );
  const chatPageEventsSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/pages/useChatPageEvents.ts'),
    'utf-8'
  );

  it('uses the current chat session title in the desktop shell header while keeping empty chat draft states quiet', () => {
    expect(appSource).toContain('sessionManager.getCurrentSessionId()');
    expect(appSource).toContain('sessionManager.get(chatHeaderSessionId)');
    expect(appSource).toContain('getChatHeaderTitleFromStoreState(chatHeaderStore?.getState())');
    expect(appSource).toContain('const desktopShellViewLabel = useMemo(() => {');
    expect(appSource).toContain('if (currentView === \'chat-v2\') {');
    expect(appSource).toContain('return currentChatHeaderTitle;');
    expect(appSource).toContain("const [currentChatHeaderTitle, setCurrentChatHeaderTitle] = useState('');");
    expect(appSource).toContain(
      "if (!chatHeaderSessionId) {\n      setCurrentChatHeaderSessionId(null);\n      setCurrentChatHeaderTitle('');"
    );
    expect(appSource).toContain("if (!state) {\n      return '';");
    // i18n 默认值已收敛到 locale 文件，调用点不再内联 defaultValue
    expect(appSource).toContain("'chat-v2': t('sidebar:navigation.chat_v2'),");
  });

  it('subscribes the chat header to current-session changes and active-session title updates', () => {
    expect(appSource).toContain("import { getHiddenDraftSessionScope } from '@/features/chat/pages/draftSession';");
    expect(appSource).toContain('const getChatHeaderTitleFromStoreState = useCallback((state?: ChatStore | null) => {');
    expect(appSource).toContain('if (getHiddenDraftSessionScope(state?.sessionMetadata)) {');
    expect(appSource).toContain("return '';");
    expect(sessionTypesSource).toContain("| 'current-session-changed'");
    expect(sessionManagerSource).toContain("type: 'current-session-changed'");
    expect(appSource).toContain('const currentChatHeaderStoreUnsubscribeRef = useRef<(() => void) | null>(null);');
    expect(appSource).toContain('currentChatHeaderStoreUnsubscribeRef.current?.();');
    expect(appSource).toContain('sessionManager.subscribe((event) => {');
    expect(appSource).toContain("event.type === 'current-session-changed'");
    expect(appSource).toContain("event.type === 'session-created'");
    expect(appSource).toContain('syncAndBindCurrentChatHeader(activeSessionId);');
    expect(appSource).toContain('activeChatHeaderStore.subscribe(');
    expect(appSource).toContain('(state, prevState) => {');
    expect(appSource).toContain('state.title !== prevState.title');
    expect(appSource).toContain('state.sessionMetadata !== prevState.sessionMetadata');
  });

  const breadcrumbBarSource = readFileSync(
    resolve(process.cwd(), 'src/components/layout/DesktopBreadcrumbBar.tsx'),
    'utf-8'
  );

  it('renders chat header title through an animated display label when a generated title arrives later', () => {
    expect(breadcrumbBarSource).toContain("import { TextSwap } from '@/components/ui/TextSwap';");
    expect(breadcrumbBarSource).toContain('<TextSwap');
    expect(breadcrumbBarSource).toContain('text={item.label}');
    expect(appSource).toContain('<DesktopBreadcrumbBar items={breadcrumbs} meta={meta} />');
    expect(appSource).toContain('label: desktopShellViewLabel');
  });

  it('keeps desktop header nav hotzone and workspace titlebar drag behavior intact', () => {
    expect(appSource).toContain('data-shell-hotzone="desktop-nav"');
    expect(appSource).toContain('desktop-shell-header-cell--workspace');
    expect(appSource).toContain('const desktopHeaderNavHotzoneLabel = t(\'chatV2:page.newSession\');');
    expect(appSource).toContain('<CommandPaletteButton onOpenReady={onCommandPaletteReady} />');
    expect(appSource).toContain('const handleDesktopTitlebarMouseDown = useCallback((event: React.MouseEvent<HTMLElement>) => {');
    expect(appSource).toContain("const dragExclusionTarget = (event.target as HTMLElement).closest('[data-no-drag]');");
    expect(appSource).toContain('void startDragging(event);');
    // Windows 无边框窄窗仍需可拖动的标题栏，工作台由自己的菜单栏接管。
    expect(chromeSource).toContain('const windowsFrame = isWindows() && !isWebUiShell();');
    expect(chromeSource).toContain('const showTitlebar = !workbenchActive && (!isSmallScreen || windowsFrame);');
    expect(chromeSource).toMatch(/\{showTitlebar && \(\s*<header\s+data-shell-layer="window-chrome"/);
    expect(chromeSource).toContain('{windowsFrame && <WindowControls />}');
    expect(chromeSource).toContain('paddingTop: showTitlebar ? `${shellTitlebarOccupiedHeight}px` : 0');
    expect(appSource).toContain('onMouseDown={handleDesktopTitlebarMouseDown}');
    expect(appSource).toContain('onMouseDown={handleHeaderHotzoneMouseDown}');
    expect(appSource).toContain('onMouseMove={handleHeaderHotzoneMouseMove}');
    expect(appSource).toContain('onMouseUp={handleHeaderHotzoneMouseUp}');
    expect(appSource).toContain('onMouseLeave={handleHeaderHotzoneMouseLeave}');
    expect(appSource).toContain('onClick={(event) => handleHeaderHotzoneClick(event, handleCreateChatSession)}');
    expect(appSource).toContain('onKeyDown={(event) => handleHeaderHotzoneKeyDown(event, handleCreateChatSession)}');
    expect(appSource).not.toContain('data-tauri-drag-region');
  });

  it('toggles maximize/restore when the desktop titlebar receives a primary-button double click', () => {
    const titlebarMouseDownStart = appSource.indexOf('const handleDesktopTitlebarMouseDown = useCallback');
    const titlebarMouseDownEnd = appSource.indexOf('const clearHeaderHotzonePress', titlebarMouseDownStart);
    const handlerSource = appSource.slice(titlebarMouseDownStart, titlebarMouseDownEnd);
    const hotzoneMouseDownStart = appSource.indexOf('const handleHeaderHotzoneMouseDown = useCallback');
    const hotzoneMouseDownEnd = appSource.indexOf('const handleHeaderHotzoneMouseMove', hotzoneMouseDownStart);
    const hotzoneHandlerSource = appSource.slice(hotzoneMouseDownStart, hotzoneMouseDownEnd);

    expect(appSource).toContain("import { getCurrentWindow } from '@tauri-apps/api/window';");
    expect(appSource).toContain('function shouldIgnoreHeaderHotzoneTarget(target: EventTarget | null, boundary?: Element)');
    expect(appSource).toContain('return closestInteractiveTarget !== null && closestInteractiveTarget !== boundary;');
    expect(appSource).toContain('const HEADER_HOTZONE_CLICK_ACTIVATION_DELAY_MS = 180;');
    expect(appSource).toContain('function clearHeaderHotzoneActivationTimer(element: HTMLElement) {');
    expect(appSource).toContain('window.clearTimeout(Number(timerId));');
    expect(appSource).toContain('window.setTimeout(() => {');
    expect(appSource).toContain('const toggleDesktopWindowMaximize = useCallback(async () => {');
    expect(appSource).toContain('const appWindow = getCurrentWindow();');
    expect(appSource).toContain('if (await appWindow.isMaximized()) {');
    expect(appSource).toContain('await appWindow.unmaximize();');
    expect(appSource).toContain('await appWindow.maximize();');
    expect(appSource).not.toContain('toggleMaximize()');
    expect(handlerSource).toContain('if (event.button !== 0) {');
    expect(handlerSource).toContain('shouldIgnoreHeaderHotzoneTarget(event.target, event.currentTarget)');
    expect(handlerSource).toContain('if (event.detail === 2) {');
    expect(handlerSource).toContain('void toggleDesktopWindowMaximize();');
    expect(handlerSource).toContain('return;');
    expect(handlerSource).toContain('void startDragging(event);');
    expect(hotzoneHandlerSource).toContain('if (event.detail === 2) {');
    expect(hotzoneHandlerSource).toContain('event.preventDefault();');
    expect(hotzoneHandlerSource).toContain('clearHeaderHotzoneActivationTimer(event.currentTarget);');
    expect(hotzoneHandlerSource).toContain("event.currentTarget.dataset.shellHotzoneSuppressClick = 'true';");
    expect(hotzoneHandlerSource).toContain('void toggleDesktopWindowMaximize();');
    expect(hotzoneHandlerSource).toContain('shouldIgnoreHeaderHotzoneTarget(event.target, event.currentTarget)');
  });

  it('keeps sidebar toggle clicks immediate while allowing new session icon double-click maximize', () => {
    const accessoryStart = appSource.indexOf('function DesktopSidebarAccessory');
    const accessoryEnd = appSource.indexOf('function DesktopHeaderNavControls', accessoryStart);
    const accessorySource = appSource.slice(accessoryStart, accessoryEnd);

    const navControlsSource = chromeSource.slice(chromeSource.indexOf('function DesktopHeaderNavControls'));

    const navControlsUsageStart = appSource.indexOf('<DesktopHeaderNavControls');
    const navControlsUsageEnd = appSource.indexOf('/>', navControlsUsageStart);
    const navControlsUsageSource = appSource.slice(navControlsUsageStart, navControlsUsageEnd);

    expect(appSource).toContain('function handleDesktopToolbarButtonMouseDown(');
    expect(appSource).toContain('function handleDesktopToolbarButtonClick(');
    expect(appSource).toContain('if (event.detail === 2) {');
    expect(appSource).toContain('void onTitlebarDoubleClick();');
    expect(appSource).toContain('if (event.detail > 1) {');
    expect(appSource).toContain('activate();');
    expect(appSource).not.toContain('shellToolbarButtonActivationTimer');

    expect(accessorySource).not.toContain('onTitlebarDoubleClick');
    expect(accessorySource).not.toContain('handleDesktopToolbarButtonMouseDown');
    expect(accessorySource).not.toContain('handleDesktopToolbarButtonClick(event, onToggle)');
    expect(accessorySource).toContain('onClick={onToggle}');
    expect(navControlsSource).toContain('onTitlebarDoubleClick');
    expect(navControlsSource).toContain('onMouseDown={(event) => handleDesktopToolbarButtonMouseDown(event, onTitlebarDoubleClick)}');
    expect(navControlsSource).toContain('onClick={(event) => handleDesktopToolbarButtonClick(event, onNewSession)}');

    expect(navControlsUsageSource).toContain('onTitlebarDoubleClick={toggleDesktopWindowMaximize}');
  });

  it('keeps a visible desktop toolbar button for creating a chat session after the history controls', () => {
    const navControlsStart = chromeSource.indexOf('function DesktopHeaderNavControls');
    const navControlsEnd = chromeSource.length;
    expect(navControlsStart).toBeGreaterThanOrEqual(0);
    expect(navControlsEnd).toBeGreaterThan(navControlsStart);

    const navControlsSource = chromeSource.slice(navControlsStart, navControlsEnd);
    const forwardButtonIndex = navControlsSource.indexOf('aria-label={forwardLabel}');
    const newSessionButtonIndex = navControlsSource.indexOf('aria-label={newSessionLabel}');

    expect(appSource).toContain("import { StudyComposeIcon } from './components/icons/StudySidebarIcons';");
    expect(navControlsSource).toContain('handleDesktopToolbarButtonClick(event, onNewSession)');
    expect(navControlsSource).toContain('<Tooltip>');
    expect(navControlsSource).toContain('<TooltipTrigger asChild>');
    expect(navControlsSource).toContain('<TooltipContent side="bottom">{newSessionLabel}</TooltipContent>');
    expect(navControlsSource).not.toContain('title={newSessionLabel}');
    expect(navControlsSource).toContain('aria-label={newSessionLabel}');
    expect(navControlsSource).toContain('<StudyComposeIcon className="h-4 w-4" />');
    expect(forwardButtonIndex).toBeGreaterThanOrEqual(0);
    expect(newSessionButtonIndex).toBeGreaterThan(forwardButtonIndex);
  });

  it('uses Tooltip for desktop shell sidebar and history controls instead of native title', () => {
    const accessoryStart = appSource.indexOf('function DesktopSidebarAccessory');
    const accessoryEnd = appSource.indexOf('function DesktopHeaderNavControls');
    expect(accessoryStart).toBeGreaterThanOrEqual(0);
    expect(accessoryEnd).toBeGreaterThan(accessoryStart);
    const accessorySource = appSource.slice(accessoryStart, accessoryEnd);

    expect(appSource).toContain("const desktopSidebarToggleLabel = t('common:navigation.toggle_sidebar');");
    expect(accessorySource).toContain('<Tooltip>');
    expect(accessorySource).toContain('<TooltipTrigger asChild>');
    expect(accessorySource).toContain('<TooltipContent side="bottom">{label}</TooltipContent>');
    expect(accessorySource).not.toContain('title={label}');

    const navControlsStart = chromeSource.indexOf('function DesktopHeaderNavControls');
    const navControlsEnd = chromeSource.length;
    expect(navControlsStart).toBeGreaterThanOrEqual(0);
    expect(navControlsEnd).toBeGreaterThan(navControlsStart);
    const navControlsSource = chromeSource.slice(navControlsStart, navControlsEnd);

    expect(navControlsSource).toContain('<TooltipContent side="bottom">{backTitle}</TooltipContent>');
    expect(navControlsSource).toContain('<TooltipContent side="bottom">{forwardTitle}</TooltipContent>');
    expect(navControlsSource).not.toContain('title={backTitle}');
    expect(navControlsSource).not.toContain('title={forwardTitle}');
  });

  it('labels desktop new-session affordances with the active chat group name when available', () => {
    expect(appSource).toContain("import { groupCache } from '@/features/chat/core/store/groupCache';");
    expect(appSource).toContain("const [currentChatHeaderGroupName, setCurrentChatHeaderGroupName] = useState('');");
    expect(appSource).toContain('const getChatHeaderGroupNameFromStoreState = useCallback((state?: ChatStore | null) => {');
    expect(appSource).toContain("return groupCache.get(state.groupId)?.name ?? '';");
    expect(appSource).toContain('state.groupId !== prevState.groupId');
    // 分组列表更新事件已迁移到统一的 app 事件总线（useAppEvent）
    expect(appSource).toContain('useAppEvent(APP_EVENTS.CHAT_GROUPS_UPDATED, () => {');
    expect(appSource).toContain('syncCurrentChatHeaderGroupName();');
    expect(appSource).toContain('const desktopHeaderNewSessionTooltipLabel = currentChatHeaderGroupName');
    expect(appSource).toContain("t('chatV2:page.newSessionInGroup', {");
    expect(appSource).toContain('groupName: currentChatHeaderGroupName');
    expect(appSource).toContain(': desktopHeaderNavHotzoneLabel;');
    expect(appSource).toContain('newSessionLabel={desktopHeaderNewSessionTooltipLabel}');
    expect(appSource).toContain('aria-label={desktopHeaderNewSessionTooltipLabel}');
    // 读取分组列表不是变更：applyGroups 只写缓存不广播，避免初次加载期间
    // 再触发一轮会话列表请求；真正的变更（增删改归档）仍需广播。
    expect(groupManagementSource).toContain('setGroupsCache(sorted);');
    const applyGroupsSource = groupManagementSource.slice(
      groupManagementSource.indexOf('const applyGroups = useCallback'),
      groupManagementSource.indexOf('const loadGroups = useCallback')
    );
    expect(applyGroupsSource).not.toContain('emitGroupListUpdated');
    expect(groupManagementSource.match(/emitGroupListUpdated\(\);/g)?.length).toBeGreaterThan(0);
    expect(chatPageEventsSource).toContain('createSession(useStudySpaceStore.getState().activeSpaceId ?? undefined)');
  });
});
