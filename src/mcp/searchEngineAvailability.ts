/**
 * 搜索引擎可用性服务与内置 MCP 轻量常量
 *
 * 用于在非 React 上下文及首屏冷启动阶段使用内置 MCP 标识与搜索引擎状态，
 * 避免在首屏阶段静态拉入 50 个内置技能 Schema 文件。
 */

import { debugLog } from '../debug-panel/debugMasterSwitch';

export const BUILTIN_SERVER_ID = '__builtin__tools';
export const BUILTIN_NAMESPACE = 'builtin-';
export const BUILTIN_SERVER_NAME = '内置工具';
export const BUILTIN_SERVER_NAME_EN = 'Built-in Tools';

export interface McpTool {
  id: string;
  name: string;
  description?: string;
  isOnline?: boolean;
  serverId?: string;
  serverName?: string;
}

export interface McpServer {
  id: string;
  name: string;
  connected: boolean;
  toolsCount: number;
  tools: McpTool[];
}

export function isBuiltinServer(serverId: string): boolean {
  return serverId === BUILTIN_SERVER_ID;
}

export function isBuiltinTool(toolName: string): boolean {
  return toolName.startsWith(BUILTIN_NAMESPACE);
}

export function stripBuiltinNamespace(toolName: string): string {
  return toolName.replace(BUILTIN_NAMESPACE, '');
}

export function getToolDisplayNameKey(toolName: string): string | undefined {
  if (toolName.startsWith(BUILTIN_NAMESPACE)) {
    const shortName = toolName.replace(BUILTIN_NAMESPACE, '');
    return `tools.${shortName}`;
  }
  return undefined;
}

export function hasToolDisplayName(toolName: string): boolean {
  return toolName.startsWith(BUILTIN_NAMESPACE);
}

export const ALL_SEARCH_ENGINE_IDS = [
  'bing_rss',
  'google_cse',
  'serpapi',
  'tavily',
  'brave',
  'searxng',
  'zhipu',
  'bocha',
  'deepseek',
] as const;

export type SearchEngineId = typeof ALL_SEARCH_ENGINE_IDS[number];

// 模块级缓存
let cachedAvailableEngines: string[] = [];
let cacheTimestamp = 0;

// 缓存有效期（5 分钟）
const CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * 更新可用搜索引擎缓存
 * 由 DialogControlContext 在加载引擎配置后调用
 */
export function setAvailableSearchEngines(engines: string[]): void {
  cachedAvailableEngines = engines.filter(
    (e): e is SearchEngineId => ALL_SEARCH_ENGINE_IDS.includes(e as SearchEngineId)
  );
  cacheTimestamp = Date.now();
  debugLog.log('[SearchEngineAvailability] Updated cache:', cachedAvailableEngines);
}

/**
 * 获取可用的搜索引擎列表
 * 内置 Bing RSS 无需配置，其他搜索引擎需要用户提供凭据或端点。
 */
export function getAvailableSearchEngines(): string[] {
  if (cacheTimestamp > 0 && Date.now() - cacheTimestamp < CACHE_TTL_MS) {
    return cachedAvailableEngines;
  }
  return ['bing_rss'];
}

/**
 * 检查缓存是否已初始化
 */
export function isSearchEnginesCacheReady(): boolean {
  return cacheTimestamp > 0 && Date.now() - cacheTimestamp < CACHE_TTL_MS;
}

/**
 * 清除缓存（用于测试或重置）
 */
export function clearSearchEnginesCache(): void {
  cachedAvailableEngines = [];
  cacheTimestamp = 0;
}
