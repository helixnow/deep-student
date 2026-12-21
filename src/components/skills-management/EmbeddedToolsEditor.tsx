/**
 * EmbeddedToolsEditor - 内嵌工具编辑器
 *
 * 用于在 Skill 编辑器中管理 embeddedTools 字段
 * 支持添加、编辑、删除工具定义
 */

import React, { useState, useCallback, useRef, useLayoutEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '../ui/shad/Input';
import { Label } from '../ui/shad/Label';
import { Textarea } from '../ui/shad/Textarea';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '../ui/shad/Select';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/shad/Collapsible';
import { Plus, Trash, CaretDown, CaretRight, Wrench, WarningCircle } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { useSkillTextarea, type SkillEditorDraftProps } from './skillEditorDraft';
import { parameterName, parameterNames, type SkillToolDraft, type validateTools } from './skillToolDraft';
import type { ToolSchema, ToolInputSchema, JsonSchemaProperty } from '@/features/chat/skills/types';

interface EmbeddedToolsEditorProps {
  fieldId: string;
  positionRef?: SkillEditorDraftProps['positionRef'];
  error?: ReturnType<typeof validateTools>;
  tools: SkillToolDraft[];
  onChange: (tools: ToolSchema[]) => void;
  disabled?: boolean;
}

const createEmptyTool = (): ToolSchema => ({
  name: '',
  description: '',
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
  },
});

const createEmptyProperty = (): JsonSchemaProperty => ({
  type: 'string',
  description: '',
});

interface AutoResizeTextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  minHeight?: number;
}

const AutoResizeTextarea: React.FC<AutoResizeTextareaProps> = ({ 
  value, 
  onChange, 
  minHeight = 60,
  className,
  ...props 
}) => {
  const textareaRef = useSkillTextarea(String(value ?? ''), true);

  return (
    <Textarea
      ref={textareaRef}
      style={{ minHeight }}
      value={value}
      onChange={onChange}
      className={cn('overflow-hidden', className)}
      {...props}
/>
  );
};

export const EmbeddedToolsEditor: React.FC<EmbeddedToolsEditorProps> = ({
  fieldId, positionRef, error, tools,
  onChange,
  disabled = false,
}) => {
  const { t } = useTranslation(['skills', 'common']);
  const [expandedTools, setExpandedTools] = useState<Set<number>>(() => {
    const last = /^tool-(\d+)-/.exec(positionRef?.current?.field ?? '');
    return new Set(last ? [Number(last[1])] : []);
  });
  const focusAfterChange = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (error) setExpandedTools((prev) => new Set(prev).add(error.index));
    const target = focusAfterChange.current;
    if (!target) return;
    focusAfterChange.current = null;
    document.getElementById(target)?.focus();
  }, [tools, error]);

  const toggleToolExpanded = useCallback((index: number) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }, []);

  const addTool = useCallback(() => {
    const newTools = [...tools, createEmptyTool()];
    focusAfterChange.current = `${fieldId}-tool-${tools.length}-name`;
    onChange(newTools);
    setExpandedTools((prev) => new Set(prev).add(newTools.length - 1));
  }, [tools, onChange, fieldId]);

  const removeTool = useCallback((index: number) => {
    const newTools = tools.filter((_, i) => i !== index);
    focusAfterChange.current = newTools.length
      ? `${fieldId}-tool-${Math.min(index, newTools.length - 1)}-trigger` : `${fieldId}-tool-add`;
    onChange(newTools);
    setExpandedTools((prev) => {
      const next = new Set<number>();
      prev.forEach((i) => {
        if (i < index) next.add(i);
        else if (i > index) next.add(i - 1);
      });
      return next;
    });
  }, [tools, onChange, fieldId]);

  const updateTool = useCallback((index: number, updates: Partial<SkillToolDraft>) => {
    const newTools = tools.map((tool, i) =>
      i === index ? { ...tool, ...updates } : tool
    );
    onChange(newTools);
  }, [tools, onChange]);

  const updateInputSchema = useCallback((
    toolIndex: number,
    schemaUpdates: Partial<ToolInputSchema>
  ) => {
    const tool = tools[toolIndex];
    updateTool(toolIndex, {
      inputSchema: { ...tool.inputSchema, ...schemaUpdates },
    });
  }, [tools, updateTool]);

  const addProperty = useCallback((toolIndex: number) => {
    const tool = tools[toolIndex];
    const existing = tool.inputSchema.properties;
    let idx = Object.keys(existing).length + 1;
    while (Object.prototype.hasOwnProperty.call(existing, `param_${idx}`)) {
      idx += 1;
    }
    const propName = `param_${idx}`;
    focusAfterChange.current = `${fieldId}-tool-${toolIndex}-param-${Object.keys(existing).length}-name`;
    updateInputSchema(toolIndex, {
      properties: {
        ...existing,
        [propName]: createEmptyProperty(),
      },
    });
  }, [tools, fieldId, updateInputSchema]);

  const removeProperty = useCallback((toolIndex: number, propName: string) => {
    const tool = tools[toolIndex];
    const { [propName]: _, ...restProps } = tool.inputSchema.properties;
    const newRequired = (tool.inputSchema.required || []).filter((r) => r !== propName);
    const names = { ...tool[parameterNames] };
    delete names[propName];
    focusAfterChange.current = `${fieldId}-tool-${toolIndex}-add`;
    updateTool(toolIndex, {
      [parameterNames]: Object.keys(names).length ? names : undefined,
      inputSchema: { ...tool.inputSchema, properties: restProps, required: newRequired },
    });
  }, [tools, fieldId, updateTool]);

  const renameProperty = (index: number, key: string, name: string) => {
    const names = { ...tools[index][parameterNames], [key]: name };
    if (name === key) delete names[key];
    updateTool(index, { [parameterNames]: Object.keys(names).length ? names : undefined });
  };

  const updateProperty = (index: number, key: string, updates: Partial<JsonSchemaProperty>) => {
    const properties = tools[index].inputSchema.properties;
    updateInputSchema(index, { properties: { ...properties, [key]: { ...properties[key], ...updates } } });
  };

  const toggleRequired = useCallback((toolIndex: number, propName: string) => {
    const tool = tools[toolIndex];
    const required = tool.inputSchema.required || [];
    const newRequired = required.includes(propName)
      ? required.filter((r) => r !== propName)
      : [...required, propName];
    updateInputSchema(toolIndex, { required: newRequired });
  }, [tools, updateInputSchema]);

  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Wrench size={14} className="text-muted-foreground" />
          <span className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
            {t('skills:editor.embedded_tools')}
          </span>
          {tools.length > 0 && (
            <span className="text-xs text-muted-foreground bg-muted/50 px-1.5 py-0.5 rounded">
              {tools.length}
            </span>
          )}
        </div>
        <DsButton
          type="button"
          variant="outline"
          size="sm"
          id={`${fieldId}-tool-add`}
          onClick={addTool}
          disabled={disabled}
          className="text-xs"
        >
          <Plus size={14} className="mr-1" />
          {t('skills:editor.add_tool')}
        </DsButton>
      </div>

      {tools.length === 0 ? (
        <div className="text-center py-8 text-muted-foreground/60 text-sm border border-dashed border-border/40 rounded-lg">
          <Wrench size={24} className="mx-auto mb-2 opacity-40" />
          <p>{t('skills:editor.no_tools')}</p>
          <p className="text-xs mt-1">
            {t('skills:editor.no_tools_hint')}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {tools.map((tool, toolIndex) => {
            const isExpanded = expandedTools.has(toolIndex) || error?.index === toolIndex;
            const base = `${fieldId}-tool-${toolIndex}`;
            const inputProps = (field: string) => {
              const invalid = error?.index === toolIndex && error.field === field;
              return {
                id: `${base}-${field}`,
                'aria-invalid': invalid,
                'aria-describedby': invalid ? `${base}-error` : undefined,
              };
            };
            const hasError = !tool.name || !tool.description;
            
            return (
              <Collapsible
                key={toolIndex}
                open={isExpanded}
                onOpenChange={() => toggleToolExpanded(toolIndex)}
                className={cn(
                  'border rounded-lg transition-all',
                  hasError ? 'border-warning/50' : 'border-border/40',
                  isExpanded && 'border-border/60'
                )}
              >
                <div
                  className={cn(
                    'flex items-center justify-between p-3 hover:bg-[var(--interactive-hover)] transition-colors rounded-t-lg',
                    !isExpanded && 'rounded-b-lg'
                  )}
                >
                  <CollapsibleTrigger
                    id={`${base}-trigger`}
                    aria-expanded={isExpanded}
                    aria-controls={isExpanded ? `${base}-fields` : undefined}
                    className="flex items-center gap-2 min-w-0 flex-1 min-h-[var(--touch-target-size)] lg:min-h-[var(--button-height)] [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                  >
                    {isExpanded ? (
                      <CaretDown size={14} className="text-muted-foreground flex-shrink-0" />
                    ) : (
                      <CaretRight size={14} className="text-muted-foreground flex-shrink-0" />
                    )}
                    <span className="font-mono text-sm truncate">
                      {tool.name || t('skills:editor.unnamed_tool')}
                    </span>
                    {hasError && (
                      <WarningCircle size={12} className="text-warning flex-shrink-0" />
                    )}
                  </CollapsibleTrigger>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">
                      {Object.keys(tool.inputSchema.properties).length} {t('skills:editor.params')}
                    </span>
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t('skills:editor.remove_tool', { name: tool.name || toolIndex + 1 })}
                      onClick={(e) => {
                        e.stopPropagation();
                        removeTool(toolIndex);
                      }}
                      disabled={disabled}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash size={12} />
                    </DsButton>
                  </div>
                </div>

                <CollapsibleContent id={`${base}-fields`} className="min-w-0 px-3 pb-3 space-y-4">
                  {error?.index === toolIndex && (
                    <p role="alert" id={`${base}-error`} className="text-xs text-destructive">{t(error.message)}</p>
                  )}
                  <div className="grid grid-cols-1 gap-3 pt-2 border-t border-border/20">
                    <div className="space-y-1.5">
                      <Label htmlFor={`${base}-name`} className="text-xs text-muted-foreground">
                        {t('skills:editor.tool_name')} *
                      </Label>
                      <Input
                        {...inputProps('name')}
                        value={tool.name}
                        onChange={(e) => updateTool(toolIndex, { name: (e.target as HTMLInputElement).value })}
                        placeholder="builtin-example_tool"
                        disabled={disabled}
                        className={cn(
                          'h-8 text-sm font-mono bg-muted/30 border-transparent',
                          !tool.name && 'border-warning/50'
                        )}
/>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor={`${base}-description`} className="text-xs text-muted-foreground">
                        {t('skills:editor.tool_description')} *
                      </Label>
                      <AutoResizeTextarea
                        {...inputProps('description')}
                        value={tool.description}
                        onChange={(e) => updateTool(toolIndex, { description: (e.target as HTMLTextAreaElement).value })}
                        placeholder={t('skills:editor.tool_description_placeholder')}
                        disabled={disabled}
                        minHeight={60}
                        className={cn(
                          'text-sm bg-muted/30 border-transparent resize-none',
                          !tool.description && 'border-warning/50'
                        )}
/>
                    </div>

                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Label className="text-xs text-muted-foreground">
                          {t('skills:editor.input_params')}
                        </Label>
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          id={`${base}-add`}
                          onClick={() => addProperty(toolIndex)}
                          disabled={disabled}
                          className="text-xs"
                        >
                          <Plus size={12} className="mr-1" />
                          {t('skills:editor.add_param')}
                        </DsButton>
                      </div>

                      {Object.keys(tool.inputSchema.properties).length === 0 ? (
                        <p className="text-xs text-muted-foreground/60 text-center py-2">
                          {t('skills:editor.no_params')}
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {Object.entries(tool.inputSchema.properties).map(([propName, prop], index) => {
                            const name = parameterName(tool, propName);
                            const isRequired = (tool.inputSchema.required || []).includes(propName);
                            return (
                              <div
                                key={propName}
                                className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-1.5 rounded-md bg-muted/20 p-2"
                              >
                                <div className="col-span-3 min-w-0 space-y-1">
                                  <Input
                                    {...inputProps(`param-${index}-name`)}
                                    aria-label={`${t('skills:editor.param_name')} ${index + 1}`}
                                    value={name}
                                    onChange={(e) => renameProperty(toolIndex, propName, e.currentTarget.value)}
                                    placeholder={t('skills:editor.param_name')}
                                    disabled={disabled}
                                    className="h-7 text-xs font-mono bg-background/50"
/>
                                  <Input
                                    {...inputProps(`param-${index}-description`)}
                                    aria-label={`${t('skills:editor.param_description')} ${name || index + 1}`}
                                    value={prop?.description || ''}
                                    onChange={(e) => updateProperty(toolIndex, propName, { description: (e.target as HTMLInputElement).value })}
                                    placeholder={t('skills:editor.param_description')}
                                    disabled={disabled}
                                    className="h-7 text-xs bg-background/50"
/>
                                </div>
                                <Select
                                  value={prop?.type || 'string'}
                                  onValueChange={(value) => updateProperty(toolIndex, propName, { type: value as JsonSchemaProperty['type'] })}
                                  disabled={disabled}
                                >
                                  <SelectTrigger aria-label={t('skills:editor.param_type', { name: name || index + 1 })} className="min-w-0 h-7 text-xs bg-background/50 border border-border/40 rounded-md px-2">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="string">string</SelectItem>
                                    <SelectItem value="number">number</SelectItem>
                                    <SelectItem value="integer">integer</SelectItem>
                                    <SelectItem value="boolean">boolean</SelectItem>
                                    <SelectItem value="array">array</SelectItem>
                                    <SelectItem value="object">object</SelectItem>
                                  </SelectContent>
                                </Select>
                                <DsButton
                                  type="button"
                                  variant={isRequired ? 'default' : 'outline'}
                                  size="sm"
                                  aria-pressed={isRequired}
                                  aria-label={`${t('skills:editor.required')} ${name || index + 1}`}
                                  onClick={() => toggleRequired(toolIndex, propName)}
                                  disabled={disabled}
                                  className="text-2xs px-2"
                                  title={isRequired ? t('skills:editor.required') : t('skills:editor.optional')}
                                >
                                  {isRequired ? '*' : '?'}
                                </DsButton>
                                <DsButton
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  aria-label={t('skills:editor.remove_param', { name: name || index + 1 })}
                                  onClick={() => removeProperty(toolIndex, propName)}
                                  disabled={disabled}
                                  className="text-muted-foreground hover:text-destructive"
                                >
                                  <Trash size={12} />
                                </DsButton>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                </CollapsibleContent>
              </Collapsible>
            );
          })}
        </div>
      )}

      <p className="text-2xs text-muted-foreground/60">
        {t('skills:editor.embedded_tools_hint')}
      </p>
    </div>
  );
};

export default EmbeddedToolsEditor;
