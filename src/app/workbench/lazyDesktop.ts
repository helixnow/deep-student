import React from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { getWorkbenchHostBridge, subscribeWorkbenchHost } from '@/shared/workbenchHost';
import { isMobilePlatform } from '@/utils/platform';
import { WORKBENCH_MODE_CACHE_KEY } from '@/app/hooks/useWorkbenchMode';
import { loadWorkbenchHost } from './load';

function HostRetry() {
  const { t } = useTranslation('common');
  const [busy, setBusy] = React.useState(false);
  const retry = () => {
    setBusy(true);
    void loadWorkbenchHost().catch(() => setBusy(false));
  };
  return React.createElement(
    'div',
    {
      role: 'alert',
      'aria-busy': busy,
      className: 'flex h-full flex-col items-center justify-center gap-3 p-4 text-sm text-foreground',
    },
    t('messages.error.load_failed'),
    React.createElement(DsButton, { onClick: retry, disabled: busy }, t('retry')),
  );
}

// React.lazy 会永久缓存结果。只缓存组件，宿主是否已安装始终以当前注册为准。
async function withWorkbenchHost<P extends object>(
  chunk: Promise<React.ComponentType<P>>,
  fallback: React.ComponentType | null,
) {
  const [Component] = await Promise.all([chunk, loadWorkbenchHost().catch(() => undefined)]);
  return {
    default: function Hosted(props: P) {
      const host = React.useSyncExternalStore(subscribeWorkbenchHost, getWorkbenchHostBridge, getWorkbenchHostBridge);
      if (host) return React.createElement(Component, props);
      return fallback ? React.createElement(fallback) : null;
    },
  };
}

/**
 * Workbench（学习 OS 桌面）的两个懒加载宿主。
 *
 * 桌面本体是独立 lazy chunk，开关关闭时不加载；AgentBridge 常驻但 return null。
 * 移动端由构建期平台字面量直接折叠成 `() => null`，Rollup 因此整块删除 dynamic import
 * ——**不要**把该比较提成常量/参数，否则产物会重新包含 features/workbench。
 *
 * 桌面与宿主桥并行加载。挂载时宿主已就绪，首个同步启动请求不会误走经典壳。
 */
export const LazyAgentBridge = React.lazy((): Promise<{ default: React.ComponentType<{ workbenchActive: boolean }> }> =>
  import.meta.env.VITE_DS_PLATFORM === 'mobile'
    ? Promise.resolve({ default: () => null })
    : withWorkbenchHost(import('@/features/workbench/agent/AgentBridge').then(m => m.AgentBridge), null),
);

// 挂载复用在途预热。预热结束后可重新请求，失败不会锁死后续挂载。
let loadingDesktop: Promise<{ default: React.ComponentType }> | undefined;
const importWorkbenchDesktop = (): Promise<{ default: React.ComponentType }> =>
  import.meta.env.VITE_DS_PLATFORM === 'mobile'
    ? Promise.resolve({ default: () => null })
    : (loadingDesktop ??= withWorkbenchHost(
      import('@/features/workbench/components/WorkbenchDesktop').then(m => m.default),
      HostRetry,
    ).finally(() => { loadingDesktop = undefined; }));
export const LazyWorkbenchDesktop = React.lazy(importWorkbenchDesktop);

/**
 * Workbench chunk 预热：OS 模式是产品默认（缺失键 → true），冷启动大概率要挂
 * WorkbenchDesktop——在模块求值期用与 workbenchMode 初始态同源的 localStorage
 * 同步预读判定后立即发起 import()，与首屏渲染并行拉取 chunk，消除瀑布式加载。
 * 不 await、错误吞掉（真正挂载时 Suspense 会正常重试/报错）。
 * 注意与 workbenchActive 的平台护栏保持一致：移动端不预热。
 * 快捷助手等辅助窗口（?window=...）不预热：它们也求值本模块，但 Workbench 闭包发出的
 * 主窗级调用会被辅助窗最小 capability 拒绝，判定与 main.tsx 的 UI 桥一致。
 */
export function prewarmWorkbenchDesktop(): void {
  try {
    if (
      import.meta.env.VITE_DS_PLATFORM !== 'mobile' &&
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(WORKBENCH_MODE_CACHE_KEY) !== 'false' &&
      !isMobilePlatform() &&
      new URLSearchParams(window.location.search).get('window') === null
    ) {
      void importWorkbenchDesktop().catch(() => { /* 预热失败无所谓，挂载时再拉 */ });
    }
  } catch { /* localStorage 不可用（隐私模式等）则跳过预热 */ }
}
