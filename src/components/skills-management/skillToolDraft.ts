import type { ToolSchema } from '@/features/chat/skills/types';

// Editable names are drafts until validated. Using them as React keys or
// writing directly to properties would remount a focused row or overwrite a
// sibling while typing. Neither symbol is serialized into a skill.
export const sourceToolIndex = Symbol('sourceToolIndex');
export const parameterNames = Symbol('parameterNames');

export type SkillToolDraft = ToolSchema & {
  [sourceToolIndex]?: number;
  [parameterNames]?: Record<string, string>;
};

export function parameterName(tool: SkillToolDraft, key: string) {
  const names = tool[parameterNames];
  return names && Object.hasOwn(names, key) ? names[key] : key;
}

export function validateTools(tools: SkillToolDraft[]) {
  const seen = new Set<string>();
  for (const [index, tool] of tools.entries()) {
    const name = tool.name.trim();
    if (!name || !tool.description.trim()) {
      return { index, field: name ? 'description' : 'name', message: 'skills:validation.tool_required' };
    }
    if (seen.has(name)) return { index, field: 'name', message: 'skills:validation.tool_duplicate' };
    seen.add(name);
    const names = new Set<string>();
    for (const [row, key] of Object.keys(tool.inputSchema.properties).entries()) {
      const value = parameterName(tool, key).trim();
      if (!value || names.has(value)) {
        return { index, field: `param-${row}-name`, message: 'skills:validation.param_invalid' };
      }
      names.add(value);
    }
  }
}

export function commitToolNames(tool: SkillToolDraft): ToolSchema {
  if (!tool[parameterNames]) return tool;
  const { [parameterNames]: _, inputSchema, ...rest } = tool;
  const rename = (key: string) => parameterName(tool, key).trim();
  return {
    ...rest,
    inputSchema: {
      ...inputSchema,
      properties: Object.fromEntries(Object.entries(inputSchema.properties).map(([key, value]) => [rename(key), value])),
      required: inputSchema.required?.map(rename),
    },
  };
}
