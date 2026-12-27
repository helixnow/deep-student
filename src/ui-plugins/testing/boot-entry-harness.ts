/** Execute the actual entry modules with inert UI/IPC boundaries, not a reimplementation of their branches. */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { lazy } from 'react';
import { ImagePreviewContext } from '../../dstu/editors/imagePreviewContext';
import { appRegistry } from '../../features/workbench/core/appRegistry';
import type { UiKernel } from '../../ui-kernel/kernel';
import { createHostUiKernel } from '../../ui-kernel/bootstrap';
import * as appKernel from '../../ui-kernel/app-kernel';
import { installOfficialUiPlugins } from '../official/install';

export interface BootCase {
  entry: 'main';
  search?: string;
  scenario?: string;
  tauri?: boolean;
  production?: boolean;
  strict?: boolean;
  nativeMobile?: boolean;
  webUi?: boolean;
  timing?: {
    maintenance: Promise<void>;
    preflight: Promise<void>;
    advance: () => Promise<unknown>;
  };
  width?: number;
}

export async function observeBoot(input: BootCase, onKernel?: (kernel: UiKernel) => void, onProvider?: (kernel: UiKernel) => void) {
  const trace: unknown[][] = [];
  let kernelBoot: Promise<UiKernel> | undefined;
  const pendingTimers: (() => void)[] = [];
  const storage = new Map<string, string>();
  type Listener = (...args: unknown[]) => unknown;
  const listeners = new Map<string, Listener[]>();
  const node = { dataset: {}, innerHTML: '', appendChild(child: any) { trace.push(['message', child.textContent]); }, querySelector: () => null };
  class HTMLElement {}
  Object.setPrototypeOf(node, HTMLElement.prototype);
  const window: any = {
    location: { search: input.search ?? '', origin: 'https://demo.test', reload() {} },
    innerWidth: input.width ?? 1280,
    addEventListener(name: string, fn: Listener) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); },
    removeEventListener() {},
    __TAURI_INTERNALS__: input.tauri ? {} : undefined,
  };
  window.parent = window;
  const named = (name: string) => Object.assign(function () {}, { displayName: name });
  const recoveryShell = named('ComponentRecoveryShell');
  const react = {
    createElement(type: any, props: any, ...children: any[]) { return { type, props, children }; },
    lazy, StrictMode: 'StrictMode', Suspense: 'Suspense',
  };
  function tree(value: any): any {
    if (value == null || typeof value !== 'object') return value;
    if (value.type?.displayName === 'UiKernelProvider') {
      onProvider?.(value.props.kernel);
      return tree(value.children[0]);
    }
    if (value.type === ImagePreviewContext.Provider) {
      if (!value.props.value) throw new Error('The application must supply an image preview component');
      return { type: 'ImagePreviewProvider', children: value.children.map(tree) };
    }
    return {
      type: typeof value.type === 'string' ? value.type : value.type?.displayName ?? value.type?.name,
      ...(value.props?.name ? { name: value.props.name } : {}),
      ...(value.props?.debugPreview ? { debugPreview: true } : {}),
      ...(input.timing && value.type === recoveryShell ? { components: value.props?.components } : {}),
      ...(value.props?.className ? { className: value.props.className } : {}),
      children: value.children.map(tree),
    };
  }
  const root = { render: (value: any) => trace.push(['render', tree(value)]) };
  const i18n = {
    addResourceBundle: (lng: string, ns: string) => trace.push(['locale', lng, ns]),
    changeLanguage: async (lng: string) => { trace.push(['language', lng]); },
  };
  const status = { recovery_required: input.scenario === 'recovery' };
  const health = input.scenario === 'blocked' ? [{ component: 'vfs', status: 'blocked' }] : [];
  const pack = {
    title: 'fixture', namespaces: ['fixture'],
    localStorage: { 'fixture.setting': 'yes' },
    prepare: async () => { trace.push(['pack.prepare']); },
    load: async () => { trace.push(['pack.load']); return named('FixtureApp'); },
  };
  const scenes = [{ meta: { id: 'scene-1' } }];
  const modules: Record<string, any> = {
    react: { default: react, ...react },
    'react-dom/client': { createRoot: () => root },
    overlayscrollbars: { OverlayScrollbars: { plugin() {} }, ClickScrollPlugin: {} },
    './lang': { demoLang: 'zh-CN' },
    '../lang': { tr: (zh: string) => zh },
    './mockIpc': { installDemoIpcMocks: (opts: any) => trace.push(['mocks', opts]) },
    './baseMocks': { installDemoAppMocks: () => trace.push(['mocks', 'pack']) },
    './locale': { loadDemoAppLocale: async () => { trace.push(['pack.locale']); } },
    './registry': { DEMO_APPS: [{ id: 'fixture', pack: async () => { trace.push(['pack']); return { default: pack }; } }] },
    '../locales/bundles/zh-CN': { default: { common: {} } },
    '../locales/bundles/en-US': { default: { common: {} } },
    './autoPlay': { installDemoAutoPlay: (options: any) => { trace.push(['autoplay', options]); return { activate() {}, continueScene() {} }; } },
    './fixtures': { DEMO_SESSIONS: scenes },
    './desktop': {
      prepareDemoDesktop: () => trace.push(['desktop.prepare']),
      arrangeDemoDesktop: async () => { trace.push(['desktop.arrange']); },
    },
    './reactRoot': { getOrCreateReactRoot: () => root },
    './utils/errorUtils': { getErrorMessage: (error: Error) => error.message },
    './utils/platform': {
      initPlatformClasses() {},
      isNativeMobileShell: () => Boolean(input.nativeMobile),
      isWebUiShell: () => Boolean(input.webUi),
    },
    './features/workbench/core/materialTier': { getMaterialTier() {} },
    './utils/chatV2DomainEventBridge': { installChatV2DomainEventBridge() {} },
    './logging/errorReporter': { installGlobalErrorReporter: () => () => {}, reportFrontendError: async () => {}, serializeUnknown: (v: any) => v },
    './dstu/editors/imagePreviewContext': { ImagePreviewContext },
    './dstu': { setDstuLogger() {}, createLoggerFromDebugPlugin() {} },
    './debug-panel/debugMasterSwitch': { debugMasterSwitch: { isEnabled: () => false, addListener: () => () => {} }, debugLog: { warn() {} } },
    './mcp/mcpService': { McpService: { dispose() {} }, bootstrapMcpFromSettings: async () => { trace.push(['runtime.mcp']); } },
    './hooks/useAppInitialization': { initializeFontSetting: async () => { trace.push(['font']); }, installCrossTabSettingsSync: () => () => {} },
    './features/data-recovery/ComponentRecoveryShell': { ComponentRecoveryShell: recoveryShell },
    './features/data-recovery/dataRecoveryApi': {
      getStartupRecoveryStatus: async () => {
        trace.push(['preflight']);
        if (input.timing) await input.timing.preflight;
        return status;
      },
    },
    './api/dataGovernance': {
      getMaintenanceStatus: async () => {
        trace.push(['maintenance']);
        if (input.timing) await input.timing.maintenance;
        return { component_health: { components: health } };
      },
    },
    './stores/systemStatusStore': { useSystemStatusStore: { getState: () => ({
      setComponentHealth(components: unknown[]) {
        if (input.timing) trace.push(['health', components, Date.now()]);
      },
    }) } },
    './features/data-recovery/debugRecoveryScenarios': {
      getRecoveryDebugScenario: () => input.scenario?.startsWith('debug:') ? input.scenario.slice(6) : null,
      clearRecoveryDebugScenario() {},
      createStartupConflictDebugStatus: () => ({}),
      createStartupPreflightFailureDebugStatus: () => ({}),
      createCoreMigrationFailureDebugIssues: () => [],
    },
    '@tauri-apps/api/core': { invoke: async (cmd: string) => { trace.push(['invoke', cmd]); return null; } },
    './quick-assistant/window': { initializeQuickAssistantGlobalShortcut: async () => () => {}, initializeQuickAssistantMainBridge: async () => () => {} },
    './features/study-time/studyTimeTracker': { startStudyTracking: () => { trace.push(['study']); return () => {}; } },
  };
  const entry = 'src/main.tsx';
  const source = fs.readFileSync(path.resolve(entry), 'utf8').replace(/import\.meta/g, '__importMeta');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  const requireModule = (id: string) => {
    if (id === './app/createAppUiKernel') {
      // Use the workbench registry that receives built-in app contributions during boot.
      const exports: any = {};
      const bootstrap = ts.transpileModule(fs.readFileSync(path.resolve('src/app/createAppUiKernel.ts'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const dependencies: Record<string, any> = {
        '../ui-kernel/bootstrap': { createHostUiKernel },
        '../ui-kernel/app-kernel': appKernel,
        '../ui-plugins/official/install': { installOfficialUiPlugins },
        '../i18n': { default: i18n },
        '../command-palette/registry/commandRegistry': { commandRegistry: { register: () => () => {}, getById: () => undefined } },
        '../features/chat/registry/blockRegistry': {
          blockRegistry: { has: () => false },
          eventRegistry: { register: () => () => {} },
          modeRegistry: { register: () => () => {} },
        },
        '../features/workbench/core/appRegistry': { appRegistry },
        './pluginWorkshop': {},
        '../features/plugin-manager/production': {},
      };
      vm.runInNewContext(bootstrap, { exports, require: (key: string) => dependencies[key] ?? {} });
      return { createAppUiKernel: async () => {
        if (input.timing) trace.push(['kernel.start']);
        const loading: Promise<UiKernel> = exports.createAppUiKernel();
        kernelBoot = loading;
        const kernel = await loading;
        onKernel?.(kernel);
        return kernel;
      } };
    }
    if (/\/ui-kernel\/react$/.test(id)) return { UiKernelProvider: named('UiKernelProvider') };
    if (/\/ui-kernel\/community$/.test(id)) return { startCommunityUiPlugins: async () => async () => {} };
    trace.push(['import', id, Boolean(window.__DS_DEMO_SHELL__)]);
    if (modules[id]) return modules[id];
    if (/\/i18n$/.test(id)) return { default: i18n };
    if (/pendingChatNavigation$/.test(id)) return { requestChatSessionNavigation: (scene: string) => trace.push(['navigate', scene]) };
    if (/sessionManager$/.test(id)) return { sessionManager: { getCurrentSessionId: () => null } };
    if (/\/useTheme$/.test(id)) return { useTheme() {} };
    return new Proxy({}, { get: (_target, key) => key === 'then' ? undefined : key === '__esModule' ? true : named(key === 'default' ? id.split('/').pop()! : String(key)) });
  };
  const context = vm.createContext({
    require: requireModule, exports: {}, window, HTMLElement,
    __importMeta: { env: { MODE: input.production ? 'production' : 'development', VITE_ENABLE_STRICT_MODE: input.strict ? 'true' : 'false', DEV: !input.production } },
    document: {
      getElementById: () => node, createElement: () => ({ className: '', textContent: '' }),
      documentElement: { classList: { toggle() {} }, setAttribute() {}, dataset: {} },
      addEventListener() {}, removeEventListener() {},
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); trace.push(['storage', k, v]); },
      removeItem: (k: string) => storage.delete(k),
    },
    URLSearchParams, console: { log() {}, warn() {}, error: (...args: any[]) => trace.push(['error', String(args[0])]) },
    setTimeout: input.timing ? setTimeout : (fn: () => void) => { pendingTimers.push(fn); return pendingTimers.length; },
    clearTimeout: input.timing ? clearTimeout : () => {},
    Date: input.scenario === 'preflight-error' ? class extends Date { static now() { return (this as any).clock = ((this as any).clock ?? 0) + 140000; } } : Date,
  });
  vm.runInContext(compiled, context, { filename: entry });
  await input.timing?.advance();
  for (let i = 0; i < 12; i++) {
    // Cold feature imports can outlive the event-loop turns used to drain the entry.
    if (kernelBoot) await kernelBoot;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return JSON.parse(JSON.stringify({ trace, demo: Boolean(window.__DS_DEMO_SHELL__) }));
}
