import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { revealMock } = vi.hoisted(() => ({ revealMock: vi.fn(() => () => {}) }));

vi.mock('../settingsSearchReveal', () => ({
  revealSettingsSection: revealMock,
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { WorkbenchSidebarLayout } from '@/features/workbench/apps/system/SystemWindowShared';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { SettingsCategoryHeader } from '../SettingsCategoryHeader';
import { SettingsMobileNavigation } from '../SettingsMobileNavigation';
import { SettingsSidebar } from '../SettingsSidebar';
import { useSettingsNavigation } from '../useSettingsNavigation';

const categories = [
  { label: '模型与 AI', defaultTab: 'apis' },
  { label: '应用体验', defaultTab: 'general' },
  { label: '输入与个性化', defaultTab: 'voice-input' },
  { label: '工具与扩展', defaultTab: 'mcp' },
  { label: '工作流与文档', defaultTab: 'automation' },
  { label: '数据与系统', defaultTab: 'statistics' },
];

function DesktopHarness({
  initialTab = 'apis',
  onTabChange = () => {},
}: {
  initialTab?: string;
  onTabChange?: (tab: string) => void;
}) {
  const navigation = useSettingsNavigation();
  const [activeTab, setActiveTab] = useState(initialTab);
  const [query, setQuery] = useState('');
  const category = navigation.sidebarCategories.find((group) =>
    group.items.some((item) => item.value === activeTab));
  const changeTab = (tab: string) => {
    setActiveTab(tab);
    onTabChange(tab);
  };

  return (
    <>
      <div data-testid="desktop-sidebar">
        <SettingsSidebar
          isSmallScreen={false}
          globalLeftPanelCollapsed={false}
          sidebarSearchQuery={query}
          setSidebarSearchQuery={setQuery}
          sidebarSearchFocused={false}
          setSidebarSearchFocused={() => {}}
          settingsSearchIndex={navigation.settingsSearchIndex}
          sidebarNavItems={navigation.sidebarNavItems}
          sidebarCategories={navigation.sidebarCategories}
          activeTab={activeTab}
          setActiveTab={changeTab}
          setSidebarOpen={() => {}}
        />
      </div>
      {category && (
        <SettingsCategoryHeader
          category={category}
          activeTab={activeTab}
          onTabChange={changeTab}
          idPrefix="settings-integration"
        />
      )}
      <div
        role="tabpanel"
        id="settings-integration-panel"
        aria-labelledby={category ? `settings-integration-tab-${activeTab}` : undefined}
        aria-label={category ? undefined : '关于'}
        data-active-tab={activeTab}
      >
        {activeTab}
      </div>
    </>
  );
}

function MobileHarness({ onOpenTab = () => {} }: { onOpenTab?: (tab: string) => void }) {
  const navigation = useSettingsNavigation();
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState('');

  return (
    <>
      <SettingsMobileNavigation
        categories={navigation.sidebarCategories}
        items={navigation.sidebarNavItems}
        searchIndex={navigation.settingsSearchIndex}
        query={query}
        onQueryChange={setQuery}
        onOpenTab={(tab) => {
          setActiveTab(tab);
          onOpenTab(tab);
        }}
      />
      <output aria-label="opened setting">{activeTab}</output>
    </>
  );
}

describe('Settings navigation integration', () => {
  beforeEach(() => {
    revealMock.mockClear();
  });

  it('shows six desktop categories and keeps About in a separate version footer', () => {
    const { container } = render(<DesktopHarness />);
    const sidebar = screen.getByTestId('desktop-sidebar');
    const categoryList = container.querySelector('[data-settings-category-list]') as HTMLElement;
    const footer = container.querySelector('[data-settings-about-footer]') as HTMLElement;

    expect(within(categoryList).getAllByRole('button').map((button) => button.getAttribute('aria-label')))
      .toEqual(categories.map((category) => category.label));
    expect(within(sidebar).getAllByRole('button')).toHaveLength(7);
    expect(within(categoryList).queryByRole('button', { name: '关于' })).not.toBeInTheDocument();
    expect(within(footer).getByText(/^v\d+\./)).toBeInTheDocument();

    fireEvent.click(within(footer).getByRole('button', { name: '关于' }));

    expect(screen.getByRole('tabpanel', { name: '关于' })).toHaveAttribute('data-active-tab', 'about');
    expect(within(footer).getByRole('button', { name: '关于' })).toHaveAttribute('aria-current', 'page');
    expect(categoryList.querySelector('[aria-current="page"]')).toBeNull();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it.each(categories)('opens the existing $defaultTab tab when selecting $label', ({ label, defaultTab }) => {
    const onTabChange = vi.fn();
    render(<DesktopHarness initialTab="about" onTabChange={onTabChange} />);

    fireEvent.click(screen.getByRole('button', { name: label }));

    expect(onTabChange).toHaveBeenCalledExactlyOnceWith(defaultTab);
    expect(screen.getByRole('tabpanel')).toHaveAttribute('data-active-tab', defaultTab);
    expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('tablist', { name: label })).toBeInTheDocument();
  });

  it('switches only the active section while its parent category remains selected', () => {
    const onTabChange = vi.fn();
    render(<DesktopHarness onTabChange={onTabChange} />);

    fireEvent.click(screen.getByRole('tab', { name: '模型分配' }));

    expect(onTabChange).toHaveBeenCalledExactlyOnceWith('models');
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(screen.getByRole('tabpanel', { name: '模型分配' })).toHaveAttribute('data-active-tab', 'models');
    expect(screen.queryByRole('tabpanel', { name: '模型服务' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '模型分配' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: '模型与 AI' })).toHaveAttribute('aria-current', 'page');

    // Selecting the already active category must not reset its selected section.
    fireEvent.click(screen.getByRole('button', { name: '模型与 AI' }));
    expect(onTabChange).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('tabpanel')).toHaveAttribute('data-active-tab', 'models');
  });

  it('derives the category and selected child from an existing document-processing deep link', () => {
    render(<DesktopHarness initialTab="document-processing" />);

    expect(screen.getByRole('button', { name: '工作流与文档' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: '模型与 AI' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('tab', { name: '文档处理' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: '文档处理' })).toHaveAttribute('data-active-tab', 'document-processing');
  });

  it.each([
    { query: 'ocr', label: 'OCR 识别设置', breadcrumb: '工作流与文档 / 文档处理', category: '工作流与文档', tab: 'document-processing', section: '文档处理' },
    { query: 'theme', label: '主题', breadcrumb: '应用体验 / 外观', category: '应用体验', tab: 'appearance', section: '外观' },
    { query: '用量', label: '数据统计', breadcrumb: '数据与系统 / 数据统计', category: '数据与系统', tab: 'statistics', section: '数据统计' },
    { query: 'token', label: '数据统计', breadcrumb: '数据与系统 / 数据统计', category: '数据与系统', tab: 'statistics', section: '数据统计' },
    { query: '侧栏', label: '侧边栏', breadcrumb: '应用体验 / 外观', category: '应用体验', tab: 'appearance', section: '外观' },
  ])('searches $query across categories without changing the legacy tab or reveal label', (entry) => {
    const onTabChange = vi.fn();
    render(<DesktopHarness onTabChange={onTabChange} />);
    const input = screen.getByRole('combobox', { name: '搜索设置...' });

    fireEvent.change(input, { target: { value: entry.query } });
    const result = screen.getByRole('option', { name: `${entry.label} ${entry.breadcrumb}` });
    expect(within(result).getByText(entry.breadcrumb)).toBeInTheDocument();
    fireEvent.click(within(result).getByRole('button'));

    expect(onTabChange).toHaveBeenCalledExactlyOnceWith(entry.tab);
    expect(revealMock).toHaveBeenCalledExactlyOnceWith(entry.label);
    expect(input).toHaveValue('');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: entry.category })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('tab', { name: entry.section })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('data-active-tab', entry.tab);
  });

  it('shows the same six mobile categories and opens their existing default sections', () => {
    const onOpenTab = vi.fn();
    const { container } = render(<MobileHarness onOpenTab={onOpenTab} />);
    const categoryList = container.querySelector('[data-settings-category-list]') as HTMLElement;

    expect(within(categoryList).getAllByRole('button').map((button) => button.getAttribute('aria-label')))
      .toEqual(categories.map((category) => category.label));
    categories.forEach(({ label, defaultTab }) => {
      fireEvent.click(within(categoryList).getByRole('button', { name: label }));
      expect(onOpenTab).toHaveBeenLastCalledWith(defaultTab);
      expect(screen.getByLabelText('opened setting')).toHaveTextContent(defaultTab);
    });
    expect(revealMock).not.toHaveBeenCalled();
  });

  it.each([
    { query: 'ocr', label: 'OCR 识别设置', breadcrumb: '工作流与文档 / 文档处理', tab: 'document-processing' },
    { query: '用量', label: '数据统计', breadcrumb: '数据与系统 / 数据统计', tab: 'statistics' },
    { query: 'token', label: '数据统计', breadcrumb: '数据与系统 / 数据统计', tab: 'statistics' },
    { query: '侧栏', label: '侧边栏', breadcrumb: '应用体验 / 外观', tab: 'appearance' },
  ])('opens mobile search result for $query directly and reveals its original label', ({ query, label, breadcrumb, tab }) => {
    const onOpenTab = vi.fn();
    render(<MobileHarness onOpenTab={onOpenTab} />);

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索设置...' }), { target: { value: query } });
    const result = screen.getByRole('button', { name: `${label} ${breadcrumb}` });
    expect(within(result).getByText(breadcrumb)).toBeInTheDocument();
    fireEvent.click(result);

    expect(onOpenTab).toHaveBeenCalledExactlyOnceWith(tab);
    expect(screen.getByLabelText('opened setting')).toHaveTextContent(tab);
    expect(revealMock).toHaveBeenCalledExactlyOnceWith(label);
  });

  it('keeps mobile About outside the categories and available during search', () => {
    const onOpenTab = vi.fn();
    const { container } = render(<MobileHarness onOpenTab={onOpenTab} />);
    const categoryList = container.querySelector('[data-settings-category-list]') as HTMLElement;
    expect(within(categoryList).queryByRole('button', { name: '关于' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索设置...' }), { target: { value: 'ocr' } });
    const footer = container.querySelector('[data-settings-about-footer]') as HTMLElement;
    expect(within(footer).getByText(/^v\d+\./)).toBeInTheDocument();
    fireEvent.click(within(footer).getByRole('button', { name: '关于' }));

    expect(onOpenTab).toHaveBeenCalledExactlyOnceWith('about');
    expect(screen.getByLabelText('opened setting')).toHaveTextContent('about');
    expect(revealMock).not.toHaveBeenCalled();
  });
});

describe('设置目录的两种键盘入口', () => {
  it.each([false, true])('组字草稿与结果不一致时不提交旧项，移动布局 = %s', (mobile) => {
    const opened = vi.fn();
    render(mobile ? <MobileHarness onOpenTab={opened} /> : <DesktopHarness onTabChange={opened} />);
    const input = screen.getByRole(mobile ? 'searchbox' : 'combobox');
    fireEvent.change(input, { target: { value: 'ocr' } });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'zhu ti' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(opened).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input, { target: { value: '主题' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(opened).toHaveBeenCalledExactlyOnceWith('appearance');
  });

  it.each([false, true])('WebDAV 直达同步分区，移动布局 = %s', (mobile) => {
    const opened = vi.fn();
    useSettingsShellStore.setState({ dataGovernanceTabTarget: null });
    render(mobile ? <MobileHarness onOpenTab={opened} /> : <DesktopHarness onTabChange={opened} />);
    const input = screen.getByRole(mobile ? 'searchbox' : 'combobox');
    fireEvent.change(input, { target: { value: 'WebDAV' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(opened).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(opened).toHaveBeenCalledExactlyOnceWith('data-governance');
    expect(useSettingsShellStore.getState().dataGovernanceTabTarget?.tab).toBe('sync');
  });

  it('移动搜索支持空白提示、无结果恢复与键盘上下返回搜索框', () => {
    const opened = vi.fn();
    render(<MobileHarness onOpenTab={opened} />);
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: ' 　' } });
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('输入关键词以搜索设置');
    fireEvent.change(input, { target: { value: 'missing-search-key' } });
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'ＯＣＲ 识别' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const result = screen.getByRole('button', { name: /OCR 识别设置/ });
    expect(result).toHaveFocus();
    fireEvent.keyDown(result, { key: 'ArrowUp' });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(opened).not.toHaveBeenCalled();
  });
});

function GuardedSidebar() {
  const nav = useSettingsNavigation();
  const [query, setQuery] = useState('');
  const activeTab = useSettingsShellStore((state) => state.activeTab);
  const request = useSettingsShellStore((state) => state.requestTabChange);
  return <SettingsSidebar {...nav} activeTab={activeTab} setActiveTab={request}
    isSmallScreen={false} globalLeftPanelCollapsed={false} sidebarSearchQuery={query}
    setSidebarSearchQuery={setQuery} sidebarSearchFocused={false}
    setSidebarSearchFocused={() => {}} setSidebarOpen={() => {}} />;
}

it('搜索遇到未保存设置，取消保留查询，确认后才落到所选子页并清空', () => {
  useSettingsShellStore.setState({ activeTab: 'workbench', dataGovernanceTabTarget: null });
  const store = useSettingsShellStore.getState();
  const unregister = store.registerDirtyChecker('workbench-browser-cdp-url', () => true);
  try {
    render(<GuardedSidebar />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'WebDAV' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useSettingsShellStore.getState().pendingTabChange).toBe('data-governance');
    act(() => store.cancelPendingTabChange());
    expect(input).toHaveValue('WebDAV');
    expect(useSettingsShellStore.getState().dataGovernanceTabTarget).toBeNull();
    fireEvent.change(input, { target: { value: '备份' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    act(() => { store.confirmPendingTabChange(); });
    expect(useSettingsShellStore.getState().dataGovernanceTabTarget?.tab).toBe('backup');
    expect(input).toHaveValue('');
  } finally {
    unregister();
    useSettingsShellStore.setState(useSettingsShellStore.getInitialState(), true);
  }
});

describe('工作台窄窗的实际抽屉与设置目录', () => {
  function openDrawer() {
    const opened = vi.fn();
    const view = render(
      <WorkbenchSidebarLayout sizeClass="compact" navLabel="设置目录" sidebar={<DesktopHarness onTabChange={opened} />}>
        <div>Settings</div>
      </WorkbenchSidebarLayout>,
    );
    const handle = view.container.querySelector('[data-wb-sys-drawer-handle]') as HTMLButtonElement;
    fireEvent.click(handle);
    const input = screen.getByRole('combobox');
    input.focus();
    return { input, opened, handle };
  }

  it('Escape 先清空文本，第二次才关闭抽屉', () => {
    const { input, handle } = openDrawer();
    fireEvent.change(input, { target: { value: 'theme' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(handle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(handle).toHaveAttribute('aria-expanded', 'false');
  });

  it('清空无结果保持打开，Enter 选中后才收起，且只激活一次', async () => {
    const { input, handle, opened } = openDrawer();
    fireEvent.change(input, { target: { value: 'missing-entry' } });
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    // 抽屉通过下个任务收起，需等候真实关闭回调。
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)); });
    expect(handle).toHaveAttribute('aria-expanded', 'true');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'ocr' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(opened).toHaveBeenCalledExactlyOnceWith('document-processing');
    await waitFor(() => expect(handle).toHaveAttribute('aria-expanded', 'false'));
  });
});
