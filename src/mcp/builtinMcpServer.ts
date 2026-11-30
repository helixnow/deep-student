/**
 * 内置 MCP 服务器定义
 *
 * 工具的 SSOT（单一事实来源）是 Skills 渐进披露系统：
 * `src/features/chat/skills/builtin-tools/`，本模块通过 `builtinToolSkills` 动态派生工具 Schema。
 */

import i18n from '@/i18n';
import { builtinToolSkills } from '../features/chat/skills/builtin-tools';
import {
  ALL_SEARCH_ENGINE_IDS,
  BUILTIN_NAMESPACE,
  BUILTIN_SERVER_ID,
  BUILTIN_SERVER_NAME,
  BUILTIN_SERVER_NAME_EN,
  getToolDisplayNameKey,
  hasToolDisplayName,
  isBuiltinServer,
  isBuiltinTool,
  stripBuiltinNamespace,
  type McpServer,
  type McpTool,
  type SearchEngineId,
} from './searchEngineAvailability';

export {
  ALL_SEARCH_ENGINE_IDS,
  BUILTIN_NAMESPACE,
  BUILTIN_SERVER_ID,
  BUILTIN_SERVER_NAME,
  BUILTIN_SERVER_NAME_EN,
  getToolDisplayNameKey,
  hasToolDisplayName,
  isBuiltinServer,
  isBuiltinTool,
  stripBuiltinNamespace,
  type McpServer,
  type McpTool,
  type SearchEngineId,
};

/** 内置服务器的界面显示名（调用时按当前语言求值） */
export function getBuiltinServerDisplayName(): string {
  return i18n.t('settings:mcp_server_list.builtinServerName', { defaultValue: BUILTIN_SERVER_NAME });
}

/**
 * 内置工具 Schema 定义
 */
export interface BuiltinToolSchema {
  name: string;
  /** i18n 翻译键，用于获取可读的工具名称 */
  displayNameKey: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

function buildBuiltinToolsFromSkills(): BuiltinToolSchema[] {
  const tools: BuiltinToolSchema[] = [];
  for (const skill of builtinToolSkills) {
    if (!skill.embeddedTools) {
      continue;
    }
    for (const tool of skill.embeddedTools) {
      const shortName = tool.name.startsWith(BUILTIN_NAMESPACE)
        ? tool.name.replace(BUILTIN_NAMESPACE, '')
        : tool.name.replace('mcp_', '');
      tools.push({
        name: tool.name,
        displayNameKey: `tools.${shortName}`,
        description: tool.description,
        inputSchema: tool.inputSchema as unknown as Record<string, unknown>,
      });
    }
  }
  return tools;
}

function applyWebSearchEngines(
  tool: BuiltinToolSchema,
  availableSearchEngines?: string[]
): BuiltinToolSchema {
  if (stripBuiltinNamespace(tool.name) !== 'web_search') {
    return tool;
  }
  const validEngines = availableSearchEngines?.filter(
    (e): e is SearchEngineId => ALL_SEARCH_ENGINE_IDS.includes(e as SearchEngineId)
  );
  if (!validEngines || validEngines.length === 0) {
    return tool;
  }
  const inputSchema =
    tool.inputSchema && typeof tool.inputSchema === 'object'
      ? { ...(tool.inputSchema as Record<string, unknown>) }
      : { type: 'object', properties: {} };
  const properties = {
    ...((inputSchema.properties as Record<string, unknown>) ?? {}),
  };
  properties.engine = {
    type: 'string',
    description: `可用的搜索引擎：${validEngines.join(', ')}。如果不指定，使用默认配置的引擎。`,
  };
  inputSchema.properties = properties;
  return {
    ...tool,
    inputSchema,
  };
}

function getBuiltinToolsFromSkills(availableSearchEngines?: string[]): BuiltinToolSchema[] {
  const tools = buildBuiltinToolsFromSkills();
  if (!availableSearchEngines) {
    return tools;
  }
  return tools.map((tool) => applyWebSearchEngines(tool, availableSearchEngines));
}

export function getBuiltinServer(_availableSearchEngines?: string[]): McpServer {
  const skills = builtinToolSkills;
  const serverName = getBuiltinServerDisplayName();

  const tools: McpTool[] = [];
  for (const skill of skills) {
    if (skill.embeddedTools) {
      for (const tool of skill.embeddedTools) {
        tools.push({
          id: tool.name,
          name: tool.name.replace(BUILTIN_NAMESPACE, ''),
          description: tool.description,
          isOnline: true,
          serverId: BUILTIN_SERVER_ID,
          serverName,
        });
      }
    }
  }

  return {
    id: BUILTIN_SERVER_ID,
    name: serverName,
    connected: true,
    toolsCount: tools.length,
    tools,
  };
}

export function getBuiltinToolSchemas(availableSearchEngines?: string[]): Array<{
  name: string;
  description?: string;
  inputSchema?: unknown;
}> {
  const allTools = getBuiltinToolsWithDynamicSchema(availableSearchEngines);
  return allTools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
}

export function getWebSearchToolSchema(availableEngines?: string[]): BuiltinToolSchema {
  const tools = getBuiltinToolsFromSkills(availableEngines);
  const webSearchTool = tools.find(
    (tool) => stripBuiltinNamespace(tool.name) === 'web_search'
  );
  if (webSearchTool) {
    return webSearchTool;
  }
  return {
    name: `${BUILTIN_NAMESPACE}web_search`,
    displayNameKey: 'tools.web_search',
    description: '搜索互联网获取最新信息。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '搜索查询文本',
        },
      },
      required: ['query'],
    },
  };
}

export function getBuiltinToolsWithDynamicSchema(availableSearchEngines?: string[]): BuiltinToolSchema[] {
  return getBuiltinToolsFromSkills(availableSearchEngines);
}
