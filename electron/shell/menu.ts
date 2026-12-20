/**
 * 应用菜单，对应 src-tauri/src/menu.rs：只在 macOS 安装（File/Edit/View/Window/Help + 应用菜单），
 * 自定义项点击时向前端 `emit` `menu://*` 事件（payload `()` → null）。Windows/Linux 不安装菜单
 * （Tauri 在这两个平台默认无菜单；Electron 默认菜单需显式移除）。
 */
import { app, Menu, type MenuItemConstructorOptions } from 'electron';

export const MENU_EVENTS = {
  preferences: 'menu://preferences',
  new_session: 'menu://new-session',
  close_window: 'menu://close-window',
  command_palette: 'menu://command-palette',
  toggle_sidebar: 'menu://toggle-sidebar',
  documentation: 'menu://documentation',
  report_issue: 'menu://report-issue',
} as const;

type MenuAccelerators = Partial<Record<keyof typeof MENU_EVENTS, string | null>>;

/** Only the main window can update the existing menu's labels and shortcut assignments. */
export function bindMenu(platform: NodeJS.Platform, version: string, emit: (event: string) => void,
  residency: { language: string }): (payload: unknown) => void {
  const accelerators: MenuAccelerators = {};
  residency.language = app.getLocale();
  const render = () => installMenu(platform, version, emit, residency.language, accelerators);
  render();
  return (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const { language, accelerators: updates } = payload as { language?: unknown; accelerators?: MenuAccelerators };
    if (typeof language === 'string' && language) residency.language = language;
    if (updates && typeof updates === 'object') {
      for (const key of Object.keys(MENU_EVENTS) as Array<keyof typeof MENU_EVENTS>) {
        const value = updates[key];
        if (value === null || typeof value === 'string') accelerators[key] = value;
      }
    }
    if (platform === 'darwin') render();
  };
}

export function installMenu(platform: NodeJS.Platform, version: string, emit: (event: string) => void,
  language = 'en-US', accelerators: MenuAccelerators = {}): void {
  if (platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  app.setAboutPanelOptions({ applicationName: 'Deep Student', applicationVersion: version, copyright: 'Deep Student contributors' });
  const en = /^en(?:-|$)/i.test(language);
  const item = (id: keyof typeof MENU_EVENTS, label: string, accelerator?: string): MenuItemConstructorOptions => ({
    id,
    label,
    ...(accelerators[id] === null ? {} : { accelerator: accelerators[id] ?? accelerator }),
    click: () => emit(MENU_EVENTS[id]),
  });
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Deep Student',
      submenu: [
        { role: 'about', label: en ? 'About Deep Student' : '关于 Deep Student' },
        { type: 'separator' },
        item('preferences', en ? 'Preferences…' : '设置…', 'CmdOrCtrl+,'),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { label: en ? 'File' : '文件', submenu: [item('new_session', en ? 'New Conversation' : '新建对话', 'CmdOrCtrl+N'), { type: 'separator' }, item('close_window', en ? 'Close Window' : '关闭窗口', 'CmdOrCtrl+W')] },
    {
      label: en ? 'Edit' : '编辑',
      submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }],
    },
    {
      label: en ? 'View' : '显示',
      submenu: [item('command_palette', en ? 'Command Palette…' : '命令面板…', 'CmdOrCtrl+K'), item('toggle_sidebar', en ? 'Toggle Sidebar' : '切换侧边栏', 'CmdOrCtrl+B'), { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    { label: en ? 'Window' : '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
    { label: en ? 'Help' : '帮助', submenu: [item('documentation', en ? 'Deep Student Documentation' : 'Deep Student 使用文档'), item('report_issue', en ? 'Report Issue…' : '反馈问题…')] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
