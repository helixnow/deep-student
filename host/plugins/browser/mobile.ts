/**
 * 移动端浏览器/搜索插件（dstu.browser, platforms: ['mobile']）：
 * - 提供 `llmWebSearchFallback`、`browserToolPolicy`、`webpageToolPolicy` 服务
 * - 实现 `network_probe`
 * - `webSearch` 服务与 `test_search_engine` / `test_web_search_connectivity` / `test_all_search_engines`
 *   由 `dstu.mobile.web-search`（browser/mobile-search.ts）提供，这里不重复注册
 * - 桌面内嵌 webview 命令（`browser_*`）仍由 `dstu.mobile.compat` 声明为不支持
 * - FeatureFlag 命令由 `dstu.settings` 注册，白名单/策略配置命令由 `dstu.mobile.web-search` 注册，避免重复注册冲突
 */
import type { Context } from '@deepseek-ai/cordis';
import { definePlugin } from '../../kernel/api.ts';
import { browserToolPolicy } from './src/tool-executor.ts';
import { indexWebpageToolPolicy } from './src/index-webpage.ts';
import { networkProbe } from './src/network-probe.ts';
import { mobileSearchFallback } from './src/web-tools.ts';
import { createHostFetch } from '../../platform/http/api.ts';

const PORTABLE_COMMANDS = ['network_probe'] as const;

export default definePlugin({
  meta: {
    id: 'dstu.browser',
    lane: 'L19-mcp-browser',
    provides: ['llmWebSearchFallback', 'browserToolPolicy', 'webpageToolPolicy'],
    platforms: ['mobile'],
    commands: [...PORTABLE_COMMANDS],
  },
  inject: ['settings', 'log'],
  apply(ctx: Context) {
    const rawLogger = (ctx.logger?.('dstu.browser') ?? ctx.log.logger('dstu.browser')) as unknown as Record<
      string,
      ((message: string) => void) | undefined
    >;
    const fetchImpl = createHostFetch(() => ctx.get('http'));
    const emitLog = (level: 'debug' | 'info' | 'warn' | 'error', message: string): void => {
      const fn = rawLogger[level] ?? rawLogger.info ?? rawLogger.warn;
      fn?.call(rawLogger, message);
    };

    ctx.provide('browserToolPolicy', browserToolPolicy);
    ctx.provide('webpageToolPolicy', indexWebpageToolPolicy);
    ctx.provide('llmWebSearchFallback', mobileSearchFallback(ctx, emitLog));

    ctx.commands.register<{
      url: string;
      method?: string | null;
      timeoutMs?: number | null;
    }>('network_probe', async ({ url, method, timeoutMs }) => (
      networkProbe(url, method ?? null, timeoutMs ?? null, fetchImpl)
    ));
  },
});

export { PORTABLE_COMMANDS as BROWSER_PORTABLE_COMMANDS };
