import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { normalizeSupportedLanguage, type SupportedLanguage } from './types/i18n';

// ============================================================================
// 性能优化：仅同步导入默认激活语言（zh-CN）的首屏核心翻译（common + sidebar）
// 非活动语种（en-US）与其余 ~1MB+ 命名空间在 i18n 初始化后按需异步加载
// 大幅减少初始 main.js 体积，缩短首屏白屏时间
// ============================================================================

import zhCNCommon from './locales/zh-CN/common.json';
import zhCNSidebar from './locales/zh-CN/sidebar.json';

// 完整命名空间列表（保持与组件 useTranslation 引用一致）
// 注：knowledge_graph 在 common.json 内；graph 无独立文件，已移除
const ALL_NS = [
  'common', 'sidebar', 'settings', 'analysis', 'enhanced_rag', 'anki',
  'template', 'data', 'chat_host', 'chat_module', 'chatV2', 'notes',
  'exam_sheet', 'card_manager', 'dev', 'drag_drop',
  'pdf', 'textbook', 'graph_conflict', 'translation',
  'essay_grading', 'app_menu', 'learningHub', 'dstu', 'migration',
  'skills', 'command_palette', 'backend_errors', 'mcp', 'workspace',
  'stats', 'llm_usage', 'review', 'practice', 'sync', 'mindmap', 'vfs',
  'forms', 'console', 'cloudStorage', 'todo', 'workbench', 'flashcards',
  'quickAssistant', 'generativeUi', 'mediaStudio', 'superAgent',
  'plugin_manager', 'agentMesh', 'onboarding',
];

const FALLBACK_NS = ALL_NS.filter((namespace) => namespace !== 'common');

const SYNC_DEFAULT_LANG: SupportedLanguage = 'zh-CN';
const SYNC_CORE_NS = ['common', 'sidebar'] as const;

// 官网演示的构建（vite.demo.config.ts）由演示入口按语言把全部文案整包加进来（src/locales/bundles），
// 这里既不打包按命名空间拆开的语言包，也不在启动后补载另一种语言
const IS_DEMO_BUILD = import.meta.env.VITE_DS_DEMO === '1';
const IS_MOBILE_BUILD = import.meta.env.VITE_DS_PLATFORM === 'mobile';

type DeferredLocaleState = {
  loadedNamespaces: Set<string>;
  inFlight: Promise<void> | null;
};

const DEFERRED_LOCALE_STATES = new Map<SupportedLanguage, DeferredLocaleState>();

function getDeferredLocaleState(lang: SupportedLanguage): DeferredLocaleState {
  const existing = DEFERRED_LOCALE_STATES.get(lang);
  if (existing) return existing;

  const created: DeferredLocaleState = {
    loadedNamespaces:
      !IS_DEMO_BUILD && lang === SYNC_DEFAULT_LANG ? new Set<string>(SYNC_CORE_NS) : new Set<string>(),
    inFlight: null,
  };
  DEFERRED_LOCALE_STATES.set(lang, created);
  return created;
}

// Vite glob 延迟导入：匹配延迟命名空间 JSON（排除已同步内联的 zh-CN common/sidebar，消除静态+动态重复映射告警）
// 每个条目是 () => Promise<module>，在调用时才加载对应 chunk
const localeModules: Record<string, () => Promise<unknown>> = IS_DEMO_BUILD
  ? {}
  : import.meta.glob([
      './locales/**/*.json',
      '!./locales/zh-CN/common.json',
      '!./locales/zh-CN/sidebar.json',
    ]);

// 初始资源：仅含默认主语言（zh-CN）的核心命名空间
const resources = IS_DEMO_BUILD
  ? {}
  : {
      'zh-CN': {
        common: zhCNCommon,
        sidebar: zhCNSidebar,
      },
    };

if (!i18n.isInitialized) {
  i18n
    .use(LanguageDetector)
    .use(initReactI18next)
    .init({
      resources,
      defaultNS: 'common',
      ns: ALL_NS,
      supportedLngs: ['en-US', 'zh-CN'],
      fallbackLng: {
        'en': ['en-US', 'zh-CN'],
        'zh': ['zh-CN'],
        default: ['zh-CN'],
      },
      fallbackNS: FALLBACK_NS,

      detection: {
        order: ['localStorage', 'navigator', 'htmlTag'],
        caches: ['localStorage'],
        lookupLocalStorage: 'i18nextLng',
      },

      interpolation: {
        escapeValue: false,
      },

      react: {
        useSuspense: false,
        bindI18nStore: 'added',
      },

      returnObjects: true,
      debug: false,
    });
  isolateCommunityNamespaces();
}

const rawChangeLanguage =
  typeof i18n.changeLanguage === 'function' ? i18n.changeLanguage.bind(i18n) : null;

/**
 * fallbackNS 是 i18next 的全局选项：任何命名空间里缺失的键都会继续到官方命名空间里找。
 * 社区插件（addBundle 注册的非官方命名空间）的键因此会串到无关的官方文案（例如 `acme:title` → “系统设置”）。
 * 只对“全部目标命名空间都不是官方命名空间”的查找临时关闭 fallbackNS；官方查找行为不变。
 */
function isolateCommunityNamespaces(): void {
  type Resolve = (keys: unknown, opt?: Record<string, unknown>) => unknown;
  const translator = (i18n as unknown as {
    translator?: {
      options: { fallbackNS?: unknown };
      resolve: Resolve;
      extractFromKey(key: string, opt: Record<string, unknown>): { namespaces: string[] };
    };
  }).translator;
  if (!translator) return;
  const official = new Set(ALL_NS);
  const resolve = translator.resolve.bind(translator);
  const communityOnly = (keys: unknown, opt: Record<string, unknown>) => {
    const list = (Array.isArray(keys) ? keys : [keys]).filter((k): k is string => typeof k === 'string');
    return list.length > 0 && list.every((key) =>
      translator.extractFromKey(key, opt).namespaces.every((ns) => !official.has(ns)));
  };
  translator.resolve = (keys, opt = {}) => {
    if (!translator.options.fallbackNS || !communityOnly(keys, opt)) return resolve(keys, opt);
    const fallbackNS = translator.options.fallbackNS;
    translator.options.fallbackNS = false;
    try {
      return resolve(keys, opt);
    } finally {
      translator.options.fallbackNS = fallbackNS;
    }
  };
}

/**
 * 异步加载指定语言的所有延迟命名空间
 * 使用 import.meta.glob 生成的懒加载器（移动端优先使用单包 bundles，失败时回退到按需模块）
 * addResourceBundle 会触发 react-i18next 的 'added' 事件，自动刷新使用对应 ns 的组件
 */
async function loadDeferredNamespaces(lang: string): Promise<void> {
  const resolvedLang = normalizeSupportedLanguage(lang);
  const state = getDeferredLocaleState(resolvedLang);

  // 同一语言只保留一个并发加载批次；批次结束后，失败的 namespace 可由下次请求重试。
  if (state.inFlight) return state.inFlight;

  const prefix = `./locales/${resolvedLang}/`;
  const tasks: Promise<void>[] = [];

  if (IS_MOBILE_BUILD && !IS_DEMO_BUILD) {
    // Each local HTTPS request crosses Android's WebView asset handler.
    // The grouped modules contain the same production namespace JSON.
    const bundle = resolvedLang === 'zh-CN' ? import('./locales/bundles/zh-CN') : import('./locales/bundles/en-US');
    tasks.push(
      bundle
        .then(({ default: bundledResources }) => {
          for (const [ns, data] of Object.entries(bundledResources)) {
            if (state.loadedNamespaces.has(ns)) continue;
            i18n.addResourceBundle(resolvedLang, ns, data, true, true);
            state.loadedNamespaces.add(ns);
          }
        })
        .catch(async (error) => {
          console.error('[i18n] Failed to load mobile locale bundle, falling back to per-namespace loaders:', resolvedLang, error);
          const fallbackTasks: Promise<void>[] = [];
          for (const [path, loader] of Object.entries(localeModules)) {
            if (!path.startsWith(prefix)) continue;
            const ns = path.slice(prefix.length).replace(/\.json$/, '');
            if (state.loadedNamespaces.has(ns)) continue;
            fallbackTasks.push(
              (async () => {
                const mod = await (loader() as Promise<{ default?: Record<string, unknown> }>);
                i18n.addResourceBundle(resolvedLang, ns, mod.default ?? mod, true, true);
                state.loadedNamespaces.add(ns);
              })(),
            );
          }
          await Promise.all(fallbackTasks);
        }),
    );
  } else {
    for (const [path, loader] of Object.entries(localeModules)) {
      if (!path.startsWith(prefix)) continue;
      // ./locales/zh-CN/settings.json -> settings
      const ns = path.slice(prefix.length).replace(/\.json$/, '');
      if (state.loadedNamespaces.has(ns)) continue;

      tasks.push(
        (async () => {
          const mod = await (loader() as Promise<{ default?: Record<string, unknown> }>);
          i18n.addResourceBundle(resolvedLang, ns, mod.default ?? mod, true, true);
          // 仅在资源真正写入 store 后置为成功；失败项保持未加载，允许后续重试。
          state.loadedNamespaces.add(ns);
        })(),
      );
    }
  }

  const batch = Promise.allSettled(tasks).then(() => undefined);
  const trackedBatch = batch.then(async () => {
    // 冷启动（如 en-US 刷新重载）时，同步初始化 resources 仅含 zh-CN，i18next 会把
    // resolvedLanguage 暂落到 zh-CN；延迟命名空间加载完成后必须重新解析当前活动语言，
    // 让依赖 i18n.resolvedLanguage 的组件同步刷新到真实语种。
    if (
      rawChangeLanguage &&
      state.loadedNamespaces.size > 0 &&
      normalizeSupportedLanguage(i18n.language) === resolvedLang &&
      i18n.resolvedLanguage !== resolvedLang
    ) {
      await rawChangeLanguage(resolvedLang).catch(() => undefined);
    }
  });
  state.inFlight = trackedBatch;

  try {
    await trackedBatch;
  } finally {
    if (state.inFlight === trackedBatch) {
      state.inFlight = null;
    }
  }
}

function requestDeferredNamespaces(lang: string): void {
  void loadDeferredNamespaces(lang).catch(() => {
    // 批次级异常也不阻塞 UI；状态已在 finally 中释放，后续语言事件仍可重试。
  });
}

if (typeof document !== 'undefined' && i18n.language) document.documentElement.lang = normalizeSupportedLanguage(i18n.language);

// 必须在首个异步加载开始前监听，避免用户在启动加载期间切换语言时漏掉事件。
i18n.on('languageChanged', (newLang) => {
  const normalized = normalizeSupportedLanguage(newLang);
  if (typeof document !== 'undefined') document.documentElement.lang = normalized;
  if (!IS_DEMO_BUILD) requestDeferredNamespaces(normalized);

  if (newLang !== normalized) {
    void i18n.changeLanguage(normalized).catch(() => {});
  }
});

// Ensure await i18n.changeLanguage(...) waits for deferred namespaces of the target language
// so synchronous/non-React callers (e.g. error/gate message helpers) don't fall back to defaultValue,
// while guarding rapid back-to-back toggles with a monotonic sequence so an older switch never overwrites a newer one.
let changeLanguageSeq = 0;
if (rawChangeLanguage) {
  i18n.changeLanguage = async (lng, callback) => {
    const seq = ++changeLanguageSeq;
    if (lng && !IS_DEMO_BUILD) {
      await loadDeferredNamespaces(normalizeSupportedLanguage(lng)).catch(() => undefined);
    }
    if (seq !== changeLanguageSeq) {
      const currentT = i18n.getFixedT(i18n.language);
      callback?.(null, currentT);
      return currentT;
    }
    return rawChangeLanguage(lng, callback);
  };
}

let resolveInitialMobileLocale: (() => void) | null = null;
const initialMobileLocaleReady: Promise<void> = IS_MOBILE_BUILD && !IS_DEMO_BUILD
  ? new Promise<void>((resolve) => {
      resolveInitialMobileLocale = resolve;
    })
  : Promise.resolve();

/**
 * 移动端构建把当前语言的全部命名空间合并为单个本地 chunk；
 * 在 BootShell 切到主界面前有界等待当前语言就绪，避免冷启动首屏先闪出一屏原始翻译键。
 * 非移动端或超时后立即放行，不阻塞首帧。
 */
export function waitForInitialMobileLocale(timeoutMs = 5000): Promise<void> {
  if (!IS_MOBILE_BUILD || IS_DEMO_BUILD) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    void initialMobileLocaleReady.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// 立即开始加载延迟命名空间（不阻塞 i18n 导出和首帧渲染）
if (!IS_DEMO_BUILD) void (async () => {
  try {
    // 优先加载启动时的当前语言，让 UI 文案尽快就位。
    const initialLang = normalizeSupportedLanguage(i18n.language);
    await loadDeferredNamespaces(initialLang);

    // 加载期间语言可能已切换；等待当前活动语言就绪，并复用 languageChanged 启动的批次。
    const activeLang = normalizeSupportedLanguage(i18n.language);
    await loadDeferredNamespaces(activeLang);
  } finally {
    resolveInitialMobileLocale?.();
  }

  // 后台加载另一种语言（供 fallback 和后续语言切换使用）。
  // 公网 / WAN（RTT 150–250ms）下这段补载的几十个语言包会与首屏字体、图标、
  // 首帧后的会话/配置请求抢带宽与连接，故延后 5s 再启动；期间用户若主动切到
  // 该语言，`languageChanged` 会立即发起同一批次（同语言批次复用 inFlight）。
  const activeLang = normalizeSupportedLanguage(i18n.language);
  const otherLang = activeLang === 'zh-CN' ? 'en-US' : 'zh-CN';
  setTimeout(() => requestDeferredNamespaces(otherLang), 5000);
})().catch(() => {
  // 保持首帧非阻塞；后续 languageChanged 仍会发起可重试加载。
});

export default i18n;
