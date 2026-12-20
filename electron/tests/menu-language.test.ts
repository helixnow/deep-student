import { expect, it, vi } from 'vitest';
import { bindMenu } from '../shell/menu.ts';

const mock = vi.hoisted(() => ({ build: vi.fn((menu) => menu) }));
vi.mock('electron', () => ({
  app: { getLocale: () => 'en-US', setAboutPanelOptions: vi.fn() },
  Menu: { buildFromTemplate: mock.build, setApplicationMenu: vi.fn() },
}));

it('updates labels without resetting disabled or reassigned shortcuts', () => {
  const emit = vi.fn();
  const residency = { language: '' };
  const sync = bindMenu('darwin', '1', emit, residency);
  const menu = () => mock.build.mock.lastCall![0];
  expect(menu()[1].submenu[0].label).toBe('New Conversation');
  sync({ accelerators: { new_session: 'CmdOrCtrl+Shift+U', command_palette: null } });
  sync({ language: 'zh-CN' });
  expect(residency.language).toBe('zh-CN');
  expect(menu()[1].submenu[0]).toMatchObject({ label: '新建对话', accelerator: 'CmdOrCtrl+Shift+U' });
  expect(menu()[3].submenu[0]).not.toHaveProperty('accelerator');
  expect(menu()[1].submenu[2].accelerator).toBe('CmdOrCtrl+W');
  menu()[1].submenu[0].click();
  expect(emit).toHaveBeenCalledWith('menu://new-session');
  sync({ language: 'en-US' });
  expect(menu()[1].submenu[0].label).toBe('New Conversation');
});
