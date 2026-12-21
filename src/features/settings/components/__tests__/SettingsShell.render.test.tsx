import React from 'react';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UiKernel, defineUiPlugin } from '@/ui-kernel/kernel';
import { UiKernelProvider } from '@/ui-kernel/react';
import settingsPlugin from '@/ui-plugins/official/settings';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import {
  MobileHeaderProvider,
  MobileLayoutProvider,
  useSetMobileHeaderActiveView,
} from '@/components/layout';
import { Settings } from '../Settings';
import { SettingsShellSidebar } from '../SettingsShellSidebar';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { consumePendingSettingsRoute, setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { triggerOpenSettingsModels } from '@/features/chat/readiness/readinessGate';
import { settingsCommands } from '@/command-palette/modules/settings.commands';

/**
 * Settings 外壳渲染冒烟：桌面工作区与移动端两级导航各渲染一次，并进入分区内容态。
 *
 * W36 把外壳拆成 useSettingsMobileShell / SettingsMainContent 等模块后，
 * 分区 hook、懒加载分区与右滑面板都不再有直接渲染 Settings 的回归测试；
 * 这里只验证外壳两种承载方式能挂载、分区内容区存在且不抛错。
 */
const state = vi.hoisted(() => ({
  mobile: false,
  small: false,
  lang: 'zh-CN' as 'en-US' | 'zh-CN',
}));

vi.mock('react-i18next', async () => {
  const [enSettings, zhSettings, enCommon, zhCommon] = await Promise.all([
    import('@/locales/en-US/settings.json'),
    import('@/locales/zh-CN/settings.json'),
    import('@/locales/en-US/common.json'),
    import('@/locales/zh-CN/common.json'),
  ]);
  const bundles: Record<'en-US' | 'zh-CN', Record<string, Record<string, unknown>>> = {
    'en-US': {
      settings: enSettings.default as Record<string, unknown>,
      common: enCommon.default as Record<string, unknown>,
    },
    'zh-CN': {
      settings: zhSettings.default as Record<string, unknown>,
      common: zhCommon.default as Record<string, unknown>,
    },
  };
  const lookup = (root: Record<string, unknown>, path: string): string | undefined => {
    if (typeof root[path] === 'string') return root[path] as string;
    let cur: unknown = root;
    for (const part of path.split('.')) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === 'string' ? cur : undefined;
  };
  const cache = new Map<
    string,
    {
      t: (key: string, opts?: unknown) => string;
      i18n: { language: string; changeLanguage: () => Promise<void> };
    }
  >();
  return {
    initReactI18next: { type: '3rdParty', init: () => {} },
    Trans: ({ i18nKey, children }: { i18nKey?: string; children?: React.ReactNode }) => (
      <>{i18nKey ?? children}</>
    ),
    useTranslation: (ns?: string | string[]) => {
      const lang = state.lang;
      const defaultNs = Array.isArray(ns) ? ns[0] : (ns ?? 'common');
      const cacheKey = `${lang}:${defaultNs}`;
      let entry = cache.get(cacheKey);
      if (!entry) {
        const t = (key: string, opts?: unknown): string => {
          if (typeof opts === 'string') return opts;
          let resolvedKey = key;
          let targetNs = defaultNs;
          if (key.includes(':')) {
            const [prefix, rest] = key.split(':', 2);
            targetNs = prefix;
            resolvedKey = rest;
          }
          const bundle = bundles[lang]?.[targetNs];
          const hit = bundle ? lookup(bundle, resolvedKey) : undefined;
          if (hit !== undefined) return hit;
          const fallback = (opts as { defaultValue?: string } | undefined)?.defaultValue;
          return typeof fallback === 'string' ? fallback : key;
        };
        entry = { t, i18n: { language: lang, changeLanguage: () => Promise.resolve() } };
        cache.set(cacheKey, entry);
      }
      return entry;
    },
  };
});

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isMobilePlatform: () => state.mobile,
}));
vi.mock('@/hooks/useBreakpoint', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useBreakpoint')>()),
  useBreakpoint: () => ({ isSmallScreen: state.small, isMobile: state.mobile, breakpoint: 'lg' }),
  useIsMobile: () => state.small,
}));
// useVendorModels 每次返回稳定引用：真实实现在 store 侧保持引用稳定，
// 这里若每次新建对象会触发 config 同步 effect 无限重跑。
vi.mock('@/hooks/useVendorModels', () => {
  const stable = {
    vendors: [], modelProfiles: [], modelAssignments: {}, resolvedApiConfigs: [],
    openAICodexAuthenticated: false, loading: false, saving: false,
    upsertVendor: vi.fn(), deleteVendor: vi.fn(), upsertModelProfile: vi.fn(), deleteModelProfile: vi.fn(),
    saveModelAssignments: vi.fn(), persistModelProfiles: vi.fn(), persistVendors: vi.fn(),
  };
  return { useVendorModels: () => stable };
});

afterEach(() => {
  state.lang = 'zh-CN';
});

function ActiveSettingsView({ props }: { props: Partial<React.ComponentProps<typeof Settings>> }) {
  const setActiveView = useSetMobileHeaderActiveView();
  React.useLayoutEffect(() => {
    setActiveView('settings');
  }, [setActiveView]);
  return <Settings onBack={() => {}} isActive {...props} />;
}

async function renderSettings(props: Partial<React.ComponentProps<typeof Settings>> = {}, withSidebar = false) {
  const kernel = new UiKernel();
  await kernel.install(settingsPlugin, { origin: 'builtin' });
  const view = render(
    <UiKernelProvider kernel={kernel}>
      <MobileLayoutProvider>
        <MobileHeaderProvider>
          {withSidebar && <SettingsShellSidebar isSmallScreen={false} globalLeftPanelCollapsed={false} />}
          <ActiveSettingsView props={props} />
        </MobileHeaderProvider>
      </MobileLayoutProvider>
    </UiKernelProvider>,
  );
  return { view, kernel };
}

describe('Settings shell renders', () => {
  it('mounts the desktop workspace without standalone category or About headings', async () => {
    state.mobile = false;
    state.small = false;
    useSettingsShellStore.setState({ activeTab: 'apis' });
    const { view, kernel } = await renderSettings();
    await waitFor(() => {
      expect(view.container.querySelector('#settings-main-content')).not.toBeNull();
    });
    expect(view.container.querySelector('[data-wb-settings-content-ready]')).not.toBeNull();
    expect(view.container.querySelector('#settings-main-content h1')).toBeNull();

    act(() => {
      useSettingsShellStore.getState().setActiveTab('about');
    });
    await waitFor(() => {
      expect(view.container.querySelector('[data-wb-settings-active-tab="about"]')).not.toBeNull();
    });
    expect(view.container.querySelector('#settings-main-content h1')).toBeNull();

    view.unmount();
    await kernel.dispose();
  });

  it('G11a: renders visible section content immediately on 360px when embeddedInWorkbench is true without a duplicate mobile shell', async () => {
    state.mobile = false;
    state.small = true;
    useSettingsShellStore.setState({ activeTab: 'general' });

    const { view, kernel } = await renderSettings({ embeddedInWorkbench: true });

    await waitFor(() => {
      expect(view.container.querySelector('[data-wb-settings-content-ready]')).not.toBeNull();
      expect(view.container.querySelector('#settings-main-content')).not.toBeNull();
    });
    expect(view.container.querySelector('[data-wb-settings-embedded="true"]')).not.toBeNull();
    // Must NOT mount the conflicting standalone mobile sections shell
    expect(view.container.querySelector('[data-settings-mobile-level="sections"]')).toBeNull();
    expect(view.container.querySelector('[data-settings-mobile-sheet-level]')).toBeNull();

    // Switching tabs from Workbench sidebar updates active content directly
    act(() => {
      useSettingsShellStore.getState().setActiveTab('about');
    });
    await waitFor(() => {
      expect(view.container.querySelector('[data-wb-settings-active-tab="about"]')).not.toBeNull();
      expect(view.container.querySelector('#settings-main-content')).not.toBeNull();
    });

    view.unmount();
    await kernel.dispose();
  });

  it.each([
    { lng: 'en-US' as const },
    { lng: 'zh-CN' as const },
  ])('keeps a single UnifiedMobileHeader without duplicate subpage header or pinned cloud sync banners in $lng', async ({ lng }) => {
    state.lang = lng;
    state.mobile = true;
    state.small = true;
    const { view, kernel } = await renderSettings();
    await waitFor(() => expect(view.container.querySelector('[data-settings-mobile-level="sections"]')).not.toBeNull());
    expect(view.container.querySelector('[data-wb-settings-content-ready]')).not.toBeNull();

    // Mobile Settings root must NOT hang extra cloud sync shortcut / quick-sync bars below the top header
    expect(view.queryByTestId('settings-mobile-cloud-sync-shortcut')).toBeNull();
    expect(view.queryByTestId('settings-mobile-quick-sync-now-btn')).toBeNull();
    expect(view.container.querySelectorAll('[data-mobile-shell="header"]')).toHaveLength(1);

    const categories = view.container.querySelector('[data-settings-category-list]') as HTMLElement;
    fireEvent.click(within(categories).getAllByRole('button')[0]!);
    await waitFor(() => expect(view.container.querySelector('[data-settings-mobile-level="content"]')).not.toBeNull());
    expect(view.container.querySelector('#settings-main-content')).not.toBeNull();

    // Mobile Settings subpages must reuse the single UnifiedMobileHeader, never rendering a second subpage header
    expect(view.queryByTestId('settings-mobile-subpage-header')).toBeNull();
    expect(view.queryByTestId('settings-mobile-right-header')).toBeNull();
    const header = view.container.querySelector('[data-mobile-shell="header"]') as HTMLElement;
    expect(header).not.toBeNull();
    const backBtn = within(header).getAllByRole('button')[0]!;
    fireEvent.click(backBtn);
    await waitFor(() => expect(view.container.querySelector('[data-settings-mobile-level="sections"]')).not.toBeNull());

    view.unmount();
    await kernel.dispose();
  });

  it('returns to the category list from the About subpage via the single UnifiedMobileHeader back button', async () => {
    state.lang = 'en-US';
    state.mobile = true;
    state.small = true;
    const { view, kernel } = await renderSettings();
    await waitFor(() => expect(view.container.querySelector('[data-settings-mobile-level="sections"]')).not.toBeNull());

    const aboutFooter = view.container.querySelector('[data-settings-about-footer]') as HTMLElement;
    expect(aboutFooter).not.toBeNull();
    fireEvent.click(within(aboutFooter).getByRole('button'));
    await waitFor(() => expect(view.container.querySelector('[data-settings-mobile-level="content"]')).not.toBeNull());

    expect(view.queryByTestId('settings-mobile-subpage-header')).toBeNull();
    const header = view.container.querySelector('[data-mobile-shell="header"]') as HTMLElement;
    expect(header).not.toBeNull();
    const backBtn = within(header).getAllByRole('button')[0]!;
    fireEvent.click(backBtn);
    await waitFor(() => expect(view.container.querySelector('[data-settings-mobile-level="sections"]')).not.toBeNull());

    view.unmount();
    await kernel.dispose();
  });
});

describe('settings entry points with real section registration', () => {
  afterEach(() => {
    state.mobile = false;
    state.small = false;
    consumePendingSettingsRoute();
    useSettingsShellStore.setState(useSettingsShellStore.getInitialState(), true);
  });

  it('resolves pending chat settings and command-palette actions before and after mount', async () => {
    state.mobile = true;
    state.small = true;
    useSettingsShellStore.setState({ activeTab: 'general' });
    triggerOpenSettingsModels();
    const { view, kernel } = await renderSettings();
    try {
      await waitFor(() => expect(view.container.querySelector('[data-settings-panel-tab="models"]')).not.toBeNull());
      expect(consumePendingSettingsRoute()).toBeNull();
      const navigate = vi.fn();
      const runCommand = (id: string) => {
        const command = settingsCommands.find((item) => item.id === id)!;
        type Dependencies = Parameters<typeof command.execute>[0];
        const dependencies: Partial<Dependencies> = { navigate };
        return command.execute(dependencies as Dependencies);
      };
      act(() => { runCommand('settings.api-config'); });
      expect(navigate).toHaveBeenCalledWith('settings');
      await waitFor(() => expect(view.container.querySelector('[data-settings-panel-tab="apis"]')).not.toBeNull());
      act(() => { runCommand('settings.restore'); });
      expect(useSettingsShellStore.getState().dataGovernanceTabTarget?.tab).toBe('backup');
      expect(consumePendingSettingsRoute()).toBeNull();
      act(() => triggerOpenSettingsModels());
      await waitFor(() => expect(view.container.querySelector('[data-settings-panel-tab="models"]')).not.toBeNull());
      expect(useSettingsShellStore.getState().dataGovernanceTabTarget).toBeNull();
    } finally {
      view.unmount();
      await kernel.dispose();
    }
  });

  it.each(['zh-CN', 'en-US'] as const)('lands on the actual heading in %s after a lazy section swap', async (lang) => {
    state.lang = lang;
    useSettingsShellStore.setState({ activeTab: 'general' });
    const { view, kernel } = await renderSettings({ embeddedInWorkbench: true }, true);
    try {
      const input = view.getByRole('combobox', { name: /搜索设置|Search settings/ });
      await waitFor(() => expect(view.container.querySelector('[data-settings-panel-tab="general"]')).not.toBeNull());
      for (const [query, tab, title] of [
        ['theme', 'appearance', lang === 'zh-CN' ? '外观 / 主题' : 'Appearance / Theme'],
        ['font', 'appearance', lang === 'zh-CN' ? '全局字体' : 'Global Font'],
        ['chat model', 'models', lang === 'zh-CN' ? '对话模型（解答 + 对话）' : 'Second Model (Answer + Chat)'],
        ['翻译模型', 'models', lang === 'zh-CN' ? '翻译专用模型（文本翻译）' : 'Translation Specialized Model (text translation)'],
        ['reranker', 'models', lang === 'zh-CN' ? '检索精选模型（提升查找准确度，可选）' : 'Search Precision Model (Optional)'],
        ['压缩模型', 'models', lang === 'zh-CN' ? '上下文压缩模型' : 'Context Compaction Model'],
        ['memory decision', 'models', lang === 'zh-CN' ? '记忆决策模型' : 'Memory Decision Model'],
        ['vl reranker', 'models', lang === 'zh-CN' ? '图文检索精选模型（可选）' : 'Visual Search Precision Model (Optional)'],
        ['AI批改', 'models', lang === 'zh-CN' ? '题库AI批改模型（评判 + 解析）' : 'Question Bank AI Grading Model (grading + analysis)'],
        ['AI出题', 'models', lang === 'zh-CN' ? '题库AI出题模型（生成题目）' : 'Question Bank AI Generation Model (question authoring)'],
        ['translation display', 'models', lang === 'zh-CN' ? '聊天翻译显示模式' : 'Chat translation display mode'],
      ]) {
        input.focus();
        fireEvent.change(input, { target: { value: query } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => {
          const landed = view.container.querySelector(`[data-settings-panel-tab="${tab}"] .settings-search-hit h3`);
          expect(landed?.textContent).toBe(title);
          expect(landed).toHaveFocus();
        }, { timeout: 1600 });
      }
    } finally {
      view.unmount();
      await kernel.dispose();
    }
  });

  it('does not surface hidden dictation shortcuts in mobile search', async () => {
    state.mobile = true;
    state.small = true;
    const { view, kernel } = await renderSettings();
    try {
      const input = await view.findByRole('searchbox');
      fireEvent.change(input, { target: { value: 'hotkey' } });
      expect(view.queryByText('听写快捷键')).toBeNull();
      expect(view.getByText('未找到匹配的设置')).toBeInTheDocument();
    } finally {
      view.unmount();
      await kernel.dispose();
    }
  });

  it('keeps a hidden manager out of mobile legacy routes even when its slot is registered', async () => {
    state.mobile = true;
    state.small = true;
    const { view, kernel } = await renderSettings();
    const renderHidden = vi.fn(() => <span>hidden manager</span>);
    try {
      await act(async () => kernel.install(defineUiPlugin({
        meta: { id: 'test.hidden.manager' },
        apply: (ctx) => ctx.ui.settings.register({
          id: 'plugin-manager', group: 'integrations', titleKey: 'settings:tabs.plugins',
          visible: () => false, component: renderHidden,
        }),
      })));
      act(() => dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'plugins' }));
      await waitFor(() => expect(view.container.querySelector('#settings-main-content')).not.toBeNull());
      expect(renderHidden).not.toHaveBeenCalled();
      expect(useSettingsShellStore.getState().activeTab).toBe('plugins');
    } finally {
      view.unmount();
      await kernel.dispose();
    }
  });

  it('preserves a pending tool-permissions target when the matching mounted event only repeats the tab', async () => {
    useSettingsShellStore.setState({ activeTab: 'general' });
    const { view, kernel } = await renderSettings();
    try {
      await waitFor(() => expect(view.container.querySelector('#settings-main-content')).not.toBeNull());
      setPendingSettingsRoute({ tab: 'mcp', section: 'tool-permissions' });
      act(() => dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'mcp' }));
      expect(useSettingsShellStore.getState().pendingSectionTarget?.section).toBe('tool-permissions');
      expect(consumePendingSettingsRoute()).toBeNull();
    } finally {
      view.unmount();
      await kernel.dispose();
    }
  });

  it('keeps a late extension route usable through load, unload and denied access', async () => {
    useSettingsShellStore.getState().setActiveTab('late-section');
    const { view, kernel } = await renderSettings({ embeddedInWorkbench: true }, true);
    const contribute = (allowed: boolean) => kernel.install(defineUiPlugin({
      meta: { id: 'test.late' },
      apply: (ctx) => ctx.ui.settings.register({
        id: 'late-section', group: 'extra', titleKey: '晚到分区',
        component: () => <div>已加载选项</div>,
        contentVisible: () => allowed,
      }),
    }));
    try {
      const unavailable = '此功能当前不可用';
      expect(await view.findByText(unavailable)).toBeInTheDocument();
      await act(async () => { await contribute(true); });
      expect(await view.findByText('已加载选项')).toBeInTheDocument();
      await act(async () => { await kernel.unload('test.late'); });
      expect(view.getByText(unavailable)).toBeInTheDocument();
      await act(async () => { await contribute(false); });
      expect(view.queryByText('已加载选项')).toBeNull();
      expect(view.getByText(unavailable)).toHaveAttribute('role', 'status');
      expect(useSettingsShellStore.getState().activeTab).toBe('late-section');
    } finally {
      view.unmount();
      await kernel.dispose();
    }
  });
});

it('keeps section scroll positions independent and lets an explicit section search reset the current panel', async () => {
  state.mobile = false;
  state.small = false;
  useSettingsShellStore.setState({ activeTab: 'general' });
  const { view, kernel } = await renderSettings({ embeddedInWorkbench: true }, true);
  try {
    const panel = (tab: string) => view.container.querySelector(`[data-settings-panel-tab="${tab}"]`);
    await waitFor(() => expect(panel('general')).not.toBeNull());
    const viewport = view.container.querySelector('.settings-scroll-viewport') as HTMLElement;
    viewport.scrollTop = 1009;
    act(() => useSettingsShellStore.getState().setActiveTab('appearance'));
    await waitFor(() => expect(panel('appearance')).not.toBeNull());
    expect(viewport.scrollTop).toBe(0);
    viewport.scrollTop = 301;
    act(() => useSettingsShellStore.getState().setActiveTab('general'));
    await waitFor(() => expect(panel('general')).not.toBeNull());
    expect(viewport.scrollTop).toBe(1009);
    const input = view.getByRole('combobox', { name: /搜索设置/ });
    input.focus();
    fireEvent.change(input, { target: { value: '常规' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(viewport.scrollTop).toBe(0);
    expect(panel('general')).toHaveFocus();
  } finally {
    view.unmount();
    await kernel.dispose();
  }
});
