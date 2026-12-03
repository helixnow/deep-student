import { afterEach, describe, expect, it } from 'vitest';

import i18n from '@/i18n';
import { localizeBrowserGateMessage, toBrowserApiError } from '../browserApi';
import { evaluateBrowserSettingsGates } from '../gates';

describe('browser user-facing messages follow the UI language', () => {
  afterEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('renders zh-CN copy unchanged', async () => {
    await i18n.changeLanguage('zh-CN');
    expect(evaluateBrowserSettingsGates('false', 'true').closeMessage).toBe(
      '内置浏览器不可用：请先启用学习桌面',
    );
    expect(localizeBrowserGateMessage('GATES_CLOSED: something')).toBe('内置浏览器不可用：功能未启用');
  });

  it('renders English copy in en-US', async () => {
    await i18n.changeLanguage('en-US');
    const gate = evaluateBrowserSettingsGates('true', 'false').closeMessage ?? '';
    expect(gate).toMatch(/^Built-in browser unavailable/);
    expect(gate).not.toMatch(/[一-鿿]/);
    expect(localizeBrowserGateMessage('feature flag ui.workbench_browser is off')).not.toMatch(
      /[一-鿿]/,
    );
  });

  it('localizes WebUI remote runtime validation errors in zh-CN and en-US with zero engineering jargon', async () => {
    const rawBackendMsg =
      'Validation error: Remote CDP browser is not configured for WebUI mode. Configure a remote browser endpoint first.';

    await i18n.changeLanguage('zh-CN');
    const zhLocalized = localizeBrowserGateMessage(rawBackendMsg);
    const zhApiErr = toBrowserApiError('browser_navigate', new Error(rawBackendMsg));
    expect(zhLocalized).toBe(
      '当前网页版环境暂不支持直接打开外部网页，请在桌面客户端中使用内置浏览器，或在连接受管浏览器服务后重试。',
    );
    expect(zhApiErr.message).toBe(zhLocalized);
    expect(zhLocalized).not.toMatch(/CDP|WebUI|VFS|SSOT|IPC|Validation error/i);

    await i18n.changeLanguage('en-US');
    const enLocalized = localizeBrowserGateMessage(rawBackendMsg);
    const enApiErr = toBrowserApiError('browser_navigate', new Error(rawBackendMsg));
    expect(enLocalized).toBe(
      "Opening external web pages directly is unavailable in browser mode. Use the desktop app's built-in browser or connect a managed browser runtime.",
    );
    expect(enApiErr.message).toBe(enLocalized);
    expect(enLocalized).not.toMatch(/[一-鿿]/);
    expect(enLocalized).not.toMatch(/CDP|WebUI|VFS|SSOT|IPC|Validation error/i);
  });
});
