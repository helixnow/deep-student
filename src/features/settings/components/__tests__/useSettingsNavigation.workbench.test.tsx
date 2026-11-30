/**
 * useSettingsNavigation — 学习桌面（Workbench）设置入口的平台门控
 *
 * 回归背景：Workbench 在移动端被 App.tsx 的 workbenchActive 平台护栏禁用，
 * 但设置页此前照常显示「学习桌面」Tab，切换后无任何作用（用户实测）。
 * 修复后移动端隐藏该 Tab 与搜索索引条目；桌面端行为不变。
 */
import { describe, expect, it, vi } from 'vitest';

const { isMobilePlatformMock } = vi.hoisted(() => ({ isMobilePlatformMock: vi.fn() }));

vi.mock('@/utils/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/platform')>();
  return {
    ...actual,
    isMobilePlatform: isMobilePlatformMock,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

import React from 'react';
import { render, renderHook, screen } from '@testing-library/react';
import { useSettingsNavigation } from '../useSettingsNavigation';
import { SettingRow, SwitchRow } from '@/components/settings/settingsTabPrimitives';

describe('useSettingsNavigation — workbench entry platform gating', () => {
  it('desktop keeps the workbench tab and indexes 学习桌面/桌面/界面 keywords', () => {
    isMobilePlatformMock.mockReturnValue(false);
    const { result } = renderHook(() => useSettingsNavigation());

    const navValues = result.current.sidebarNavItems.map((item) => item.value);
    expect(navValues).toContain('workbench');
    const workbenchEntries = result.current.settingsSearchIndex.filter((item) => item.tab === 'workbench');
    expect(workbenchEntries.length).toBeGreaterThan(1);
    const allWorkbenchKeywords = workbenchEntries.flatMap((item) => item.keywords);
    expect(allWorkbenchKeywords).toContain('学习桌面');
    expect(allWorkbenchKeywords).toContain('桌面');
    expect(allWorkbenchKeywords).toContain('界面');
  });

  it('mobile hides the workbench tab and its search entries', () => {
    isMobilePlatformMock.mockReturnValue(true);
    const { result } = renderHook(() => useSettingsNavigation());

    const navValues = result.current.sidebarNavItems.map((item) => item.value);
    expect(navValues).not.toContain('workbench');
    expect(
      result.current.settingsSearchIndex.some((item) => item.tab === 'workbench'),
    ).toBe(false);
    // 相邻 Tab 不受影响（守卫只收 workbench）
    expect(navValues).toContain('memory');
    expect(navValues).toContain('appearance');
  });

  it('SwitchRow exposes aria-label and SettingRow aligns purely to @container without md:w-auto mismatch', () => {
    const { container } = render(
      <div>
        <SwitchRow
          title="自动隐藏 Dock"
          checked={false}
          onCheckedChange={vi.fn()}
        />
        <SettingRow title="最长录音（毫秒）">
          <input aria-label="最长录音（毫秒）" />
        </SettingRow>
      </div>,
    );

    const toggle = screen.getByRole('switch', { name: '自动隐藏 Dock' });
    expect(toggle).toHaveAttribute('aria-label', '自动隐藏 Dock');

    const input = screen.getByRole('textbox', { name: '最长录音（毫秒）' });
    const controlWrapper = input.parentElement!;
    expect(controlWrapper.className).toContain('[@container_(min-width:600px)]:w-auto');
    expect(controlWrapper.className).not.toContain('md:w-auto');
    expect(controlWrapper.className).not.toContain('max-md:');
    expect(container).toBeTruthy();
  });
});
