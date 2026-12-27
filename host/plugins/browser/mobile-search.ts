/** External provider search, without Electron's browser window or the desktop MCP registry. */
import { definePlugin } from '../../kernel/core.ts';
import { installWebTools } from './src/web-tools.ts';

export default definePlugin({
  meta: {
    id: 'dstu.mobile.web-search', lane: 'L19-mcp-browser', platforms: ['mobile'],
    provides: ['webSearch', 'webFetch'],
    commands: [
      'test_search_engine', 'test_all_search_engines', 'test_web_search_connectivity',
      'get_cn_whitelist_config', 'get_provider_strategies_config', 'save_provider_strategies_config',
    ],
  },
  inject: ['settings', 'http'],
  apply(ctx) {
    installWebTools(ctx, (level, message) => ctx.logger('web-search')[level](message));
  },
});
