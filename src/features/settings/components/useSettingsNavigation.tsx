import { useMemo, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BookOpen,
  Brain,
  ChartBar,
  ClockCountdown,
  FileText,
  Flask,
  Globe,
  Keyboard,
  Microphone,
  Palette,
  Plug,
  PuzzlePiece,
  Robot,
  Shield,
  SlidersHorizontal,
  SquaresFour,
  Wrench,
} from '@phosphor-icons/react';
import { isMobilePlatform } from '@/utils/platform';

/**
 * 设置导航的分类 accent（窄屏导航图标色）。
 *
 * 只写 token 引用，不写 hex：色值本体（亮色 / 暗色 / prefers-contrast 三档）
 * 定义在 src/styles/theme-colors.css 的 --settings-nav-accent-* 里。曾经这里
 * 直接写死浅色 hex（#e5ad3d 等），暗色下图标亮度不足且不随主题走。
 */
export const SETTINGS_NAV_ACCENT = {
  amber: 'var(--settings-nav-accent-amber)',
  blue: 'var(--settings-nav-accent-blue)',
  slate: 'var(--settings-nav-accent-slate)',
  purple: 'var(--settings-nav-accent-purple)',
  orange: 'var(--settings-nav-accent-orange)',
  green: 'var(--settings-nav-accent-green)',
  sky: 'var(--settings-nav-accent-sky)',
  pink: 'var(--settings-nav-accent-pink)',
  coral: 'var(--settings-nav-accent-coral)',
  teal: 'var(--settings-nav-accent-teal)',
  indigo: 'var(--settings-nav-accent-indigo)',
  violet: 'var(--settings-nav-accent-violet)',
} as const;

export type SettingsSidebarNavItem = {
  value: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  tourId?: string;
  mobileDescription?: string;
  mobileAccent?: string;
};

/**
 * 设置页一级分类。
 *
 * child items 继续使用旧的 tab value，方便保留深链接、事件跳转和已有的
 * lazy render 分支；分类只负责收敛导航层级。
 */
export type SettingsSidebarCategory = {
  value: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  items: SettingsSidebarNavItem[];
};

export type SettingsSearchIndexItem = {
  tab: string;
  label: string;
  keywords: string[];
  subTab?: string;
};

/** 扩展允许独立注册不属于任何分类的入口。「关于」由底部按钮承载。 */
export function settingsDirectoryEntries(categories: SettingsSidebarCategory[], items: SettingsSidebarNavItem[]) {
  const grouped = new Set(categories.flatMap((category) => category.items.map((item) => item.value)));
  return [...categories, ...items.filter((item) => item.value !== 'about' && !grouped.has(item.value))];
}

/**
 * Enrich slot-driven settings search index with complete Data Governance / Sync / WebDAV /
 * Pairing / Backup / Restore entries so searching in either desktop or mobile Settings
 * immediately surfaces Data Governance and navigates directly to the matching sub-tab.
 */
export function mergeDataGovernanceSearchEntries(
  baseIndex: SettingsSearchIndexItem[],
  t: (key: string, opts?: Record<string, unknown>) => string,
): SettingsSearchIndexItem[] {
  const hasDataGovernance = baseIndex.some((item) => item.tab === 'data-governance');
  const hasWorkbench = baseIndex.some((item) => item.tab === 'workbench');
  const hasAppearance = baseIndex.some((item) => item.tab === 'appearance');
  const hasStats = baseIndex.some((item) => item.tab === 'statistics');
  if (!hasDataGovernance && !hasWorkbench && !hasAppearance && !hasStats) return baseIndex;

  const extraEntries: SettingsSearchIndexItem[] = [];

  if (hasStats) {
    extraEntries.push({
      tab: 'statistics',
      label: t('settings:tabs.statistics'),
      keywords: ['统计', '使用统计', '数据统计', '用量', '消耗', '计费', 'token', 'tokens', '开销', '调用', '配额', 'usage', 'stats', 'statistics', 'cost'],
    });
  }

  if (hasAppearance) {
    extraEntries.push(
      {
        tab: 'appearance',
        label: t('settings:tabs.appearance'),
        keywords: ['界面', '外观', '主题', '字体', 'interface', 'appearance', 'theme'],
      },
      {
        tab: 'appearance',
        label: t('settings:appearance.sidebar.title'),
        keywords: ['sidebar', 'navigation', '侧栏', '侧边栏', '导航栏'],
      },
      {
        tab: 'appearance',
        label: t('settings:appearance.sidebar.position'),
        keywords: ['sidebar position', '侧栏', '侧边栏', '侧栏位置', '侧边栏位置'],
      },
    );
  }

  if (hasWorkbench) {
    extraEntries.push(
      {
        tab: 'workbench',
        label: t('workbench:settings.sectionTitle'),
        keywords: [
          'workbench', '学习桌面', '桌面', '界面', '窗口', '工作台', '工作区',
          '壁纸', '程序坞', 'workspace', 'desktop', 'interface', 'window', 'dock', 'wallpaper',
        ],
      },
      {
        tab: 'workbench',
        label: t('workbench:settings.mode.title'),
        keywords: ['学习桌面', '桌面', '界面', '界面模式', '经典布局', '窗口化', 'workbench', 'desktop', 'interface', 'classic'],
      },
      {
        tab: 'workbench',
        label: t('workbench:settings.wallpaper.title'),
        keywords: ['壁纸', '桌面壁纸', '背景', '学习桌面', '桌面', 'wallpaper', 'background', 'desktop'],
      },
      {
        tab: 'workbench',
        label: t('workbench:settings.dockSize.title'),
        keywords: ['dock', '程序坞', '应用栏', '图标大小', '学习桌面', '桌面'],
      },
      {
        tab: 'workbench',
        label: t('workbench:settings.desktopWidgets.title'),
        keywords: ['桌面组件', '日程', '简报', '小组件', 'widget', 'agenda', 'briefing', '桌面'],
      },
      {
        tab: 'workbench',
        label: t('workbench:settings.browserEnabled.title'),
        keywords: ['内置浏览器', '浏览器', 'browser', '学习桌面', '桌面'],
      },
      {
        tab: 'workbench',
        label: t('workbench:settings.agentControl.title'),
        keywords: ['AI 助手操控', '桌面操控', 'agent control', '学习桌面', '桌面'],
      },
    );
  }

  if (hasDataGovernance) {
    extraEntries.push(
      {
        tab: 'data-governance',
        label: t('data:governance.title'),
        keywords: [
          'data governance', '数据治理', 'import', 'export', 'sync', '同步', 'cloud storage', '云存储',
          'webdav', 's3', 'ftp', 'e2ee', 'pairing', '设备配对', '配对', 'backup', '备份',
          'restore', '恢复', 'quarantine', '隔离', 'conflict', '冲突', '全局版本', 'snapshots',
        ],
      },
      {
        tab: 'data-governance',
        subTab: 'sync',
        label: t('data:governance.tab_sync'),
        keywords: [
          'sync', '同步', '多端同步', '双向同步', '云同步', 'cloud sync', 'webdav',
          '云存储', 'cloud storage', 's3', 'ftp', 'e2ee', '加密', 'device pairing',
          'pairing', '设备配对', '配对', 'qr', '二维码', '扫码', 'dspair', 'conflict', '冲突', 'quarantine', '隔离',
        ],
      },
      {
        tab: 'data-governance',
        subTab: 'sync',
        label: t('cloudStorage:title', { defaultValue: 'Cloud Storage' }),
        keywords: [
          'webdav', 'cloud storage', '云存储', '云端备份', 's3', 'ftp', 'nextcloud',
          '坚果云', 'jianguoyun', 'sync root', '同步根目录', 'app-specific password', '应用专用密码', 'sync', '同步',
        ],
      },
      {
        tab: 'data-governance',
        subTab: 'sync',
        label: t('sync:pairing.cardTitle', { defaultValue: 'Device Pairing & Quick Sync' }),
        keywords: [
          'device pairing', '设备配对', '配对', 'pairing', 'qr', '二维码', '扫码', 'pin', 'dspair', 'sync', '同步',
        ],
      },
      {
        tab: 'data-governance',
        subTab: 'backup',
        label: t('data:governance.backup'),
        keywords: ['backup', 'export', '备份', '导出', '恢复点', 'restore point', 'snapshot', 'zip'],
      },
      {
        tab: 'data-governance',
        subTab: 'backup',
        label: t('data:governance.restore'),
        keywords: ['restore', 'import', '恢复', '导入', 'backup', '备份'],
      },
      {
        tab: 'data-governance',
        subTab: 'overview',
        label: t('data:governance.tab_overview'),
        keywords: ['overview', '概览', 'health check', '健康检查', '数据治理'],
      },
      {
        tab: 'data-governance',
        subTab: 'audit',
        label: t('data:governance.tab_audit'),
        keywords: ['audit', '审计', '全局版本', 'snapshots', '日志'],
      },
      {
        tab: 'data-governance',
        subTab: 'cache',
        label: t('data:governance.tab_cache'),
        keywords: ['cache', '缓存', 'media cache', '媒体缓存'],
      },
    );
  }

  const entries = new Map<string, SettingsSearchIndexItem>();
  for (const item of [...baseIndex, ...extraEntries]) {
    const key = `${item.tab}:${item.label}`;
    const existing = entries.get(key);
    entries.set(key, {
      ...item,
      subTab: item.subTab ?? existing?.subTab,
      keywords: [...new Set([...(existing?.keywords ?? []), ...item.keywords])],
    });
  }
  return [...entries.values()];
}

export function useSettingsNavigation() {
  const { t } = useTranslation(['settings', 'common', 'data', 'workbench', 'sync', 'cloudStorage']);

  const isMobile = isMobilePlatform();
  const hidePlugins = isMobile;
  // Mobile platforms have no physical keyboard, so keep shortcut settings out of the mobile navigation.
  const hideShortcuts = isMobile;
  // 学习桌面（Workbench）为桌面端专属（App.tsx workbenchActive 的平台护栏）：
  // 移动端该功能不可用，设置入口一并隐藏，避免「开关存在但无作用」的困惑。
  const hideWorkbench = isMobile;

  const sidebarNavGroups = useMemo<SettingsSidebarNavItem[][]>(() => ([
    [
      {
        value: 'apis',
        icon: Robot,
        label: t('settings:tabs.api_config'),
        tourId: 'settings-tab-apis',
        mobileDescription: t('settings:mobile_descriptions.apis'),
        mobileAccent: SETTINGS_NAV_ACCENT.amber,
      },
      {
        value: 'models',
        icon: Flask,
        label: t('settings:tabs.model_assignment'),
        tourId: 'settings-tab-models',
        mobileDescription: t('settings:mobile_descriptions.models'),
        mobileAccent: SETTINGS_NAV_ACCENT.blue,
      },
    ],
    [
      {
        value: 'general',
        icon: SlidersHorizontal,
        label: t('settings:tabs.general'),
        mobileDescription: t('settings:mobile_descriptions.general'),
        mobileAccent: SETTINGS_NAV_ACCENT.slate,
      },
      {
        value: 'voice-input',
        icon: Microphone,
        label: t('settings:tabs.voice_input'),
        mobileDescription: t('settings:mobile_descriptions.voice_input'),
        mobileAccent: SETTINGS_NAV_ACCENT.coral,
      },
      {
        value: 'memory',
        icon: Brain,
        label: t('settings:tabs.memory'),
        mobileDescription: t('settings:mobile_descriptions.memory'),
        mobileAccent: SETTINGS_NAV_ACCENT.teal,
      },
      ...(!hideWorkbench
        ? [
            {
              value: 'workbench',
              icon: SquaresFour,
              label: t('settings:tabs.workbench'),
              mobileDescription: t('settings:mobile_descriptions.workbench'),
              mobileAccent: SETTINGS_NAV_ACCENT.indigo,
            },
          ]
        : []),
      {
        value: 'appearance',
        icon: Palette,
        label: t('settings:tabs.appearance'),
        mobileDescription: t('settings:mobile_descriptions.appearance'),
        mobileAccent: SETTINGS_NAV_ACCENT.purple,
      },
      {
        value: 'automation',
        icon: ClockCountdown,
        label: t('settings:tabs.automation'),
        mobileDescription: t('settings:mobile_descriptions.automation'),
        mobileAccent: SETTINGS_NAV_ACCENT.orange,
      },
    ],
    [
      {
        value: 'mcp',
        icon: Plug,
        label: t('settings:tabs.mcp_tools'),
        mobileDescription: t('settings:mobile_descriptions.mcp'),
        mobileAccent: SETTINGS_NAV_ACCENT.green,
      },
      {
        value: 'search',
        icon: Globe,
        label: t('settings:tabs.external_search'),
        mobileDescription: t('settings:mobile_descriptions.search'),
        mobileAccent: SETTINGS_NAV_ACCENT.sky,
      },
      ...(!hidePlugins
        ? [{
            value: 'plugins',
            icon: PuzzlePiece,
            label: t('settings:tabs.plugins'),
            mobileDescription: t('settings:mobile_descriptions.plugins'),
            mobileAccent: SETTINGS_NAV_ACCENT.purple,
          }]
        : []),
    ],
    [
      {
        value: 'statistics',
        icon: ChartBar,
        label: t('settings:tabs.statistics'),
        mobileDescription: t('settings:mobile_descriptions.statistics'),
        mobileAccent: SETTINGS_NAV_ACCENT.sky,
      },
      {
        value: 'data-governance',
        icon: Shield,
        label: t('settings:tabs.data_governance'),
        mobileDescription: t('settings:mobile_descriptions.data_governance'),
        mobileAccent: SETTINGS_NAV_ACCENT.sky,
      },
    ],
    [
      {
        value: 'params',
        icon: Wrench,
        label: t('settings:tabs.params'),
        mobileDescription: t('settings:mobile_descriptions.params'),
        mobileAccent: SETTINGS_NAV_ACCENT.amber,
      },
      {
        value: 'document-processing',
        icon: FileText,
        label: t('settings:tabs.document_processing'),
        mobileDescription: t('settings:mobile_descriptions.document_processing'),
        mobileAccent: SETTINGS_NAV_ACCENT.violet,
      },
      ...(!hideShortcuts
        ? [{
            value: 'shortcuts',
            icon: Keyboard,
            label: t('settings:tabs.shortcuts'),
            mobileDescription: t('settings:mobile_descriptions.shortcuts'),
            mobileAccent: SETTINGS_NAV_ACCENT.slate,
          }]
        : []),
      {
        value: 'about',
        icon: BookOpen,
        label: t('settings:tabs.about'),
        mobileDescription: t('settings:mobile_descriptions.about'),
        mobileAccent: SETTINGS_NAV_ACCENT.pink,
      },
    ],
  ]), [t, hidePlugins, hideShortcuts, hideWorkbench]);

  const sidebarNavItems = useMemo(() => sidebarNavGroups.flat(), [sidebarNavGroups]);

  const sidebarCategories = useMemo<SettingsSidebarCategory[]>(() => {
    const itemByValue = new Map(sidebarNavItems.map((item) => [item.value, item]));
    const pick = (values: string[]) => values
      .map((value) => itemByValue.get(value))
      .filter((item): item is SettingsSidebarNavItem => Boolean(item));

    return [
      {
        value: 'ai',
        label: t('settings:categories.ai'),
        icon: Robot,
        items: pick(['apis', 'models', 'params']),
      },
      {
        value: 'experience',
        label: t('settings:categories.experience'),
        icon: SlidersHorizontal,
        items: pick(['general', 'appearance', 'workbench', 'shortcuts']),
      },
      {
        value: 'personalization',
        label: t('settings:categories.personalization'),
        icon: Brain,
        items: pick(['voice-input', 'memory']),
      },
      {
        value: 'integrations',
        label: t('settings:categories.integrations'),
        icon: Plug,
        items: pick(['mcp', 'search', 'plugins']),
      },
      {
        value: 'workflow',
        label: t('settings:categories.workflow'),
        icon: ClockCountdown,
        items: pick(['automation', 'document-processing']),
      },
      {
        value: 'data',
        label: t('settings:categories.data'),
        icon: Shield,
        items: pick(['statistics', 'data-governance']),
      },
    ].filter((category) => category.items.length > 0);
  }, [sidebarNavItems, t]);

  const settingDetails = useMemo<SettingsSearchIndexItem[]>(() => [
    { tab: 'appearance', label: t('settings:appearance.theme.title'), keywords: ['theme', 'dark', 'light', 'appearance'] },
    { tab: 'appearance', label: t('settings:appearance.font.title'), keywords: ['font', 'typeface'] },
    { tab: 'appearance', label: t('settings:appearance.font.size_label'), keywords: ['font size'] },
    { tab: 'appearance', label: t('settings:appearance.font.heading_label'), keywords: ['heading font'] },
    { tab: 'appearance', label: t('settings:appearance.font.body_label'), keywords: ['body font'] },
    { tab: 'appearance', label: t('settings:appearance.sidebar.title'), keywords: ['sidebar', 'navigation', '侧栏', '侧边栏', '导航栏'] },
    { tab: 'appearance', label: t('settings:appearance.sidebar.position'), keywords: ['sidebar position', '侧栏', '侧边栏', '侧栏位置', '侧边栏位置'] },
    { tab: 'general', label: t('settings:language.title'), keywords: ['language'] },
    {
      tab: 'general',
      label: t('settings:system_authorization.title'),
      keywords: ['permission', 'authorization', 'notification', 'microphone', 'file access', '权限', '授权', '通知', '麦克风', '文件访问'],
    },
    {
      tab: 'voice-input',
      label: t('settings:voice_input.title'),
      keywords: ['voice input', 'dictation', 'asr', 'microphone', 'speech to text', '听写', '语音输入'],
    },
    { tab: 'automation', label: t('settings:automation.title'), keywords: ['automation', 'schedule', 'reminder', 'agent', '自动化', '定时', '调度'] },
    { tab: 'automation', label: t('settings:subagentProfiles.title'), keywords: ['subagent', 'profile', 'persona', 'agent', '子代理', '档案', '智能体'] },
    {
      tab: 'voice-input',
      label: t('settings:voice_input.shortcut_title'),
      keywords: ['hotkey', 'shortcut', 'keyboard', 'press to talk', 'toggle dictation', '快捷键'],
    },
    {
      tab: 'voice-input',
      label: t('settings:voice_input.dictionary_title'),
      keywords: ['dictionary', 'vocabulary', 'pronunciation hints', '词典', '短语'],
    },
    {
      tab: 'voice-input',
      label: t('settings:voice_input.history_title'),
      keywords: ['history', 'recent dictation', 'transcript recovery', '历史记录', '转写记录'],
    },
    { tab: 'memory', label: t('settings:memory.title'), keywords: ['memory', '记忆', '本地记忆'] },
    ...(!hideWorkbench
      ? [{ tab: 'workbench', label: t('workbench:settings.sectionTitle'), keywords: ['workbench', '工作台', '工作区', 'workspace'] }]
      : []),
    { tab: 'document-processing', label: t('settings:pdf.title', { defaultValue: 'PDF 设置' }), keywords: ['pdf', 'PDF'] },
    { tab: 'document-processing', label: t('settings:ocr.title', { defaultValue: 'OCR 设置' }), keywords: ['ocr', 'OCR', '文字识别'] },
    { tab: 'apis', label: t('settings:api.add_api_config'), keywords: ['API', 'add', 'config'] },
    { tab: 'apis', label: t('settings:api.modal.basic_info'), keywords: ['basic', 'API name', 'endpoint'] },
    { tab: 'apis', label: t('settings:api.modal.fields.api_key'), keywords: ['apikey', 'api key', 'key'] },
    { tab: 'apis', label: t('settings:api.modal.model_adapter'), keywords: ['adapter', 'openai', 'azure', 'gemini', 'claude'] },
    { tab: 'models', label: t('settings:api.model2_title'), keywords: ['chat model', 'conversation', 'reasoning'] },
    { tab: 'models', label: t('settings:api.embedding_title'), keywords: ['embedding', 'RAG', 'vector'] },
    { tab: 'models', label: t('settings:api.reranker_title'), keywords: ['reranker', 'RAG'] },
    { tab: 'models', label: t('settings:api.anki_card_title'), keywords: ['anki', 'card'] },
    { tab: 'mcp', label: t('settings:mcp.server'), keywords: ['mcp', 'server', 'tool'] },
    { tab: 'mcp', label: t('settings:mcp.add_server'), keywords: ['add server', 'mcp'] },
    ...(!hidePlugins
      ? [
          { tab: 'plugins', label: t('settings:tabs.plugins'), keywords: ['plugin', 'ilink', 'wechat', '微信', 'clawbot', '集成'] },
          { tab: 'plugins', label: t('settings:plugins.scan_qr'), keywords: ['qr', '扫码', '绑定'] },
        ]
      : []),
    { tab: 'search', label: t('settings:search_engine.title'), keywords: ['search engine', 'google', 'bing', 'tavily', 'searxng', 'deepseek'] },
    { tab: 'search', label: 'SearXNG', keywords: ['searxng', 'search'] },
    { tab: 'search', label: 'Tavily', keywords: ['tavily', 'search', 'api'] },
    { tab: 'search', label: 'Exa', keywords: ['exa', 'search'] },
    { tab: 'statistics', label: t('settings:statistics.learning_time'), keywords: ['learning time', 'statistics'] },
    { tab: 'statistics', label: t('settings:statistics.chat_stats'), keywords: ['chat stats', 'session'] },
    { tab: 'statistics', label: t('settings:statistics.heatmap'), keywords: ['heatmap', 'activity'] },
    {
      tab: 'data-governance',
      label: t('data:governance.title'),
      keywords: [
        'data governance', 'import', 'export', 'sync', '同步', 'cloud storage', '云存储',
        'webdav', 's3', 'ftp', 'e2ee', 'pairing', '配对', 'quarantine', '隔离', 'conflict', '冲突',
      ],
    },
    { tab: 'data-governance', label: t('data:governance.backup'), keywords: ['backup', 'export', '备份'] },
    { tab: 'data-governance', label: t('data:governance.restore'), keywords: ['restore', 'import', '恢复'] },
    { tab: 'params', label: t('common:settings.chat_stream.card_title'), keywords: ['timeout', 'stream', '超时', '流式'] },
    { tab: 'params', label: t('settings:cards.search_settings_title'), keywords: ['fts', 'semantic', 'search', '语义搜索'] },
    ...(!hideShortcuts
      ? [{ tab: 'shortcuts', label: t('settings:tabs.shortcuts'), keywords: ['shortcuts', 'keyboard', 'hotkey'] }]
      : []),
    { tab: 'about', label: t('settings:tabs.about'), keywords: ['about', 'version', 'acknowledgements'] },
  ], [t, hidePlugins, hideShortcuts, hideWorkbench]);

  // Index section titles as well as individual controls, so old names remain
  // discoverable after their entries move into categories.
  const settingsSearchIndex = useMemo<SettingsSearchIndexItem[]>(() => {
    const categoryByTab = new Map(sidebarCategories.flatMap((category) =>
      category.items.map((item) => [item.value, category.label] as const)));
    const sectionEntries = sidebarNavItems.map((item) => ({
      tab: item.value,
      label: item.label,
      keywords: [item.value, categoryByTab.get(item.value) ?? ''],
    }));
    const entries = new Map<string, SettingsSearchIndexItem>();
    for (const item of [...sectionEntries, ...settingDetails]) {
      const key = `${item.tab}:${item.label}`;
      const existing = entries.get(key);
      entries.set(key, {
        ...item,
        keywords: [...new Set([...(existing?.keywords ?? []), ...item.keywords])],
      });
    }
    return mergeDataGovernanceSearchEntries([...entries.values()], t);
  }, [sidebarCategories, sidebarNavItems, settingDetails, t]);

  return {
    sidebarNavGroups,
    sidebarNavItems,
    sidebarCategories,
    settingsSearchIndex,
  };
}
