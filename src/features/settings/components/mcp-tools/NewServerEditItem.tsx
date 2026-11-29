import React, { useState, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash, CaretDown, CaretUp, CodeBlock, FileCode } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { UnifiedCodeEditor } from '@/components/shared/UnifiedCodeEditor';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/shad/Select';
import { ApiKeyField } from '../ApiKeyField';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';
import type { McpServer } from './types';

type NewServerFieldErrors = {
  name?: string;
  url?: string;
  command?: string;
};

function isValidUrlForTransport(raw: string, transport: McpServer['transportType']): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (transport === 'websocket') {
      return parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
    }
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function hasOpenInnerOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[data-radix-popper-content-wrapper], [data-state="open"][role="menu"], [data-state="open"][role="listbox"], [role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"]), [data-wb-apps-open="true"], .cm-tooltip-autocomplete',
    ),
  );
}

// 新建服务器编辑项组件
export function NewServerEditItem({
  onSave,
  onCancel
}: {
  onSave: (data: Partial<McpServer>) => boolean | Promise<boolean>;
  onCancel: () => void;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const [editMode, setEditMode] = useState<'form' | 'json'>('form');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<NewServerFieldErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isSubmittingRef = useRef(false);
  isSubmittingRef.current = isSubmitting;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const commandInputRef = useRef<HTMLInputElement | null>(null);

  // 捕获阶段优先消费 Escape：无内层弹层/IME 组词时先收起新增服务器内联表单，
  // 阻止事件继续传递至 SettingsAppWindow 的 document 捕获监听而误关整个设置窗口。
  useEventRegistry(
    [
      {
        target: 'window',
        type: 'keydown',
        options: true,
        listener: (event) => {
          const e = event as KeyboardEvent;
          if (e.key !== 'Escape' || e.defaultPrevented || isComposingKeyEvent(e)) return;
          if (isSubmittingRef.current) return;
          const container = containerRef.current;
          if (!container || !container.isConnected) return;
          if (container.closest('[hidden], [aria-hidden="true"]')) return;
          if (typeof window !== 'undefined' && window.getComputedStyle(container).visibility === 'hidden') {
            return;
          }
          const windowShell = container.closest<HTMLElement>('[data-wb-window]');
          if (windowShell && !windowShell.hasAttribute('data-focused')) return;
          if (hasOpenInnerOverlay()) return;
          e.preventDefault();
          e.stopPropagation();
          onCancelRef.current();
        },
      },
    ],
    [],
  );

  const clearFieldError = (field: keyof NewServerFieldErrors) => {
    setFieldErrors(prev => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const normalizeTransportType = useCallback((raw: unknown): 'stdio' | 'websocket' | 'sse' | 'streamable_http' => {
    const v = String(raw ?? '').trim().toLowerCase();
    if (v === 'streamable-http' || v === 'streamablehttp' || v === 'http') return 'streamable_http';
    if (v === 'ws') return 'websocket';
    if (v === 'stdio' || v === 'websocket' || v === 'sse' || v === 'streamable_http') return v;
    return 'sse';
  }, []);

  // 使用 useState 确保 ID 在组件生命周期内稳定
  const [newServerId] = useState(() => `mcp_${Date.now()}`);
  
  const [formData, setFormData] = useState({
    name: '',
    transportType: 'sse' as McpServer['transportType'],
    url: '',
    command: '',
    args: '',
    namespace: '',
    apiKey: '',
    env: {} as Record<string, string>
  });
  const [showApiKey, setShowApiKey] = useState(false);

  const buildServerJson = () => {
    const config: Record<string, unknown> = {
      mcpServers: {
        [formData.name || 'example']: {
          type: formData.transportType,
          ...(formData.transportType === 'stdio' ? {
            command: formData.command || '',
            args: formData.args.split(',').map(s => s.trim()).filter(Boolean),
          } : {
            url: formData.url || '',
          }),
          ...(formData.env && Object.keys(formData.env).length > 0 ? { env: formData.env } : {}),
          ...(formData.namespace ? { namespace: formData.namespace } : {}),
          ...(formData.apiKey ? { apiKey: formData.apiKey } : {}),
        }
      }
    };
    return JSON.stringify(config, null, 2);
  };

  const defaultJsonExample = JSON.stringify(
    {
      mcpServers: {
        example: {
          type: 'sse',
          url: 'https://mcp.api-inference.modelscope.net/sse',
        },
      },
    },
    null,
    2
  );

  const [jsonInput, setJsonInput] = useState(defaultJsonExample);
  const [showAdvanced, setShowAdvanced] = useState(false);

  // 环境变量操作
  const envEntries = Object.entries(formData.env);

  const addEnvRow = () => {
    let index = 1;
    let candidate = `ENV_${index}`;
    while (candidate in formData.env) {
      index++;
      candidate = `ENV_${index}`;
    }
    setFormData({ ...formData, env: { ...formData.env, [candidate]: '' } });
  };

  const updateEnvKey = (oldKey: string, newKey: string) => {
    const next = { ...formData.env };
    const val = next[oldKey];
    delete next[oldKey];
    if (newKey) next[newKey] = val ?? '';
    setFormData({ ...formData, env: next });
  };

  const updateEnvValue = (key: string, value: string) => {
    setFormData({ ...formData, env: { ...formData.env, [key]: value } });
  };

  const removeEnvRow = (key: string) => {
    const next = { ...formData.env };
    delete next[key];
    setFormData({ ...formData, env: next });
  };

  // 切换编辑模式时同步数据
  const handleModeSwitch = (newMode: 'form' | 'json') => {
    if (newMode === editMode) return;

    if (newMode === 'json') {
      setJsonInput(buildServerJson());
      setJsonError(null);
    } else {
      try {
        const parsed = JSON.parse(jsonInput);
        if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
          const [serverName, serverConfig] = Object.entries(parsed.mcpServers)[0] as [string, any];
          if (serverConfig) {
            setFormData({
              name: serverName || formData.name,
              transportType: normalizeTransportType(
                serverConfig.type ||
                  serverConfig.transportType ||
                  (serverConfig.command ? 'stdio' : 'sse')
              ),
              url: serverConfig.url || '',
              command: serverConfig.command || '',
              args: Array.isArray(serverConfig.args) ? serverConfig.args.join(', ') : (serverConfig.args || ''),
              namespace: serverConfig.namespace || '',
              apiKey: serverConfig.apiKey || '',
              env: serverConfig.env || {}
            });
          }
        }
        setJsonError(null);
      } catch (err) {
        setJsonError(`${t('settings:mcp_errors.json_parse_error')}${(err as Error).message}`);
        return;
      }
    }
    setEditMode(newMode);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    // 表单模式校验：显式内联提示并高亮字段，不依赖不可见的原生 type="url" 气泡
    if (editMode === 'form') {
      const nextErrors: NewServerFieldErrors = {};
      let firstInvalidRef: React.RefObject<HTMLInputElement | null> | null = null;
      if (!formData.name.trim()) {
        nextErrors.name = t('settings:validations.enter_tool_name');
        firstInvalidRef ??= nameInputRef;
      }
      if (formData.transportType === 'stdio') {
        if (!formData.command.trim()) {
          nextErrors.command = t('settings:validations.enter_command');
          firstInvalidRef ??= commandInputRef;
        }
      } else if (!isValidUrlForTransport(formData.url, formData.transportType)) {
        nextErrors.url =
          formData.transportType === 'websocket'
            ? t('settings:validations.invalid_ws_url')
            : t('settings:validations.invalid_http_url');
        firstInvalidRef ??= urlInputRef;
      }
      if (Object.keys(nextErrors).length > 0) {
        setFieldErrors(nextErrors);
        firstInvalidRef?.current?.focus();
        firstInvalidRef?.current?.scrollIntoView?.({ block: 'nearest' });
        return;
      }
      setFieldErrors({});
    }

    setIsSubmitting(true);
    try {
      if (editMode === 'json') {
        const parsed = JSON.parse(jsonInput);
        if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
          const [serverName, serverConfig] = Object.entries(parsed.mcpServers)[0] as [string, any];
          if (serverConfig) {
            const newServer: Partial<McpServer> = {
              id: newServerId,
              name: serverName,
              transportType: normalizeTransportType(
                serverConfig.type || serverConfig.transportType || (serverConfig.command ? 'stdio' : 'sse')
              ),
              url: serverConfig.url,
              command: serverConfig.command,
              args: serverConfig.args,
              namespace: serverConfig.namespace,
              apiKey: serverConfig.apiKey,
              env: serverConfig.env
            };
            await onSave(newServer);
            return;
          }
        }
        // 兼容简单格式
        const newServer: Partial<McpServer> = {
          id: newServerId,
          name: parsed.name || 'Untitled',
          transportType: normalizeTransportType(parsed.transportType || parsed.type || (parsed.command ? 'stdio' : 'sse')),
          url: parsed.url,
          command: parsed.command,
          args: parsed.args,
          namespace: parsed.namespace,
          apiKey: parsed.apiKey,
          env: parsed.env,
        };
        await onSave(newServer);
        return;
      }

      // 表单模式提交
      const newServer: Partial<McpServer> = {
        id: newServerId,
        name: formData.name,
        transportType: formData.transportType,
        namespace: formData.namespace || undefined,
        apiKey: formData.apiKey || undefined,
        env: Object.keys(formData.env).length > 0 ? formData.env : undefined
      };

      if (formData.transportType === 'stdio') {
        newServer.command = formData.command;
        newServer.args = formData.args.split(',').map(s => s.trim()).filter(Boolean);
      } else {
        newServer.url = formData.url;
      }

      await onSave(newServer);
    } catch (err) {
      setJsonError(`${t('settings:mcp_errors.json_format_error')}${(err as Error).message}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      ref={containerRef}
      data-mcp-inline-editor="true"
      className="rounded-lg overflow-hidden bg-muted/30 border border-border/60"
    >
      {/* 标题栏 */}
      <div className="flex items-center gap-3 px-4 py-3 border-b border-border/40">
        <span className="text-sm font-medium text-foreground">
          {t('settings:mcp_server_list.new_server')}
        </span>
      </div>

      {/* 编辑面板 */}
      <div className="p-4 space-y-6">
        {/* 模式切换标签 */}
        <div className="flex items-center gap-1 p-1 bg-muted/30 rounded-lg w-fit border border-border/40">
          <DsButton variant="ghost" size="sm" onClick={() => handleModeSwitch('form')} className={cn('[@media(pointer:coarse)]:!min-h-11', editMode === 'form' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
            <FileCode className="w-3.5 h-3.5" />
            {t('settings:mcp_server_edit.form_mode')}
          </DsButton>
          <DsButton variant="ghost" size="sm" onClick={() => handleModeSwitch('json')} className={cn('[@media(pointer:coarse)]:!min-h-11', editMode === 'json' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
            <CodeBlock className="w-3.5 h-3.5" />
            JSON
          </DsButton>
        </div>

        <form onSubmit={handleSubmit} noValidate className="space-y-6">
          {editMode === 'form' ? (
            <>
              {/* 表单模式内容 */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* 名称 */}
                <div>
                  <label className="text-2xs text-muted-foreground uppercase tracking-wider mb-1.5 block">
                    {t('settings:mcp_server_edit.server_name')} *
                  </label>
                  <Input
                    ref={nameInputRef}
                    value={formData.name}
                    onChange={(e) => {
                      clearFieldError('name');
                      setFormData({ ...formData, name: e.target.value });
                    }}
                    placeholder={t('settings:mcp_server_edit.server_name_placeholder')}
                    aria-invalid={Boolean(fieldErrors.name)}
                    className={cn(fieldErrors.name && 'border-destructive focus-visible:ring-destructive')}
                    autoFocus
                  />
                  {fieldErrors.name && (
                    <p role="alert" data-testid="new-server-error-name" className="mt-1 text-xs text-destructive">
                      {fieldErrors.name}
                    </p>
                  )}
                </div>

                {/* ID */}
                <div>
                  <label className="text-2xs text-muted-foreground uppercase tracking-wider mb-1.5 block">
                    ID
                  </label>
                  <Input
                    value={newServerId}
                    disabled
                    className="font-mono bg-muted/50 text-muted-foreground"
                  />
                </div>
              </div>

              {/* 传输类型 */}
              <div>
                <label className="text-2xs text-muted-foreground uppercase tracking-wider mb-1.5 block">
                  {t('settings:mcp_server_edit.transport_type')}
                </label>
                <Select
                  value={formData.transportType}
                  onValueChange={(val) => {
                    setFieldErrors(prev => (prev.name ? { name: prev.name } : {}));
                    setFormData({ ...formData, transportType: val as McpServer['transportType'] });
                  }}
                >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="sse">{t('settings:mcp_transport.sse_server_events')}</SelectItem>
                  <SelectItem value="websocket">{t('settings:mcp_transport.websocket')}</SelectItem>
                  <SelectItem value="streamable_http">{t('settings:mcp_transport.http_streamable')}</SelectItem>
                  <SelectItem value="stdio">{t('settings:mcp_transport.stdio_local_process')}</SelectItem>
                </SelectContent>
              </Select>
              </div>

              {/* URL / Command */}
              {formData.transportType === 'stdio' ? (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  <div>
                    <label className="text-2xs text-muted-foreground uppercase tracking-wider mb-1.5 block">
                      {t('settings:mcp_server_edit.command')} *
                    </label>
                  <Input
                    ref={commandInputRef}
                    {...TECHNICAL_INPUT_PROPS}
                    value={formData.command}
                    onChange={(e) => {
                      clearFieldError('command');
                      setFormData({ ...formData, command: e.target.value });
                    }}
                    aria-invalid={Boolean(fieldErrors.command)}
                    className={cn('font-mono', fieldErrors.command && 'border-destructive focus-visible:ring-destructive')}
                    placeholder="npx, node, python..."
                  />
                  {fieldErrors.command && (
                    <p role="alert" data-testid="new-server-error-command" className="mt-1 text-xs text-destructive">
                      {fieldErrors.command}
                    </p>
                  )}
                </div>
                <div>
                  <label className="text-2xs text-muted-foreground uppercase tracking-wider mb-1.5 block">
                    {t('settings:mcp_server_edit.args')}
                  </label>
                  <Input
                    {...TECHNICAL_INPUT_PROPS}
                    value={formData.args}
                    onChange={(e) => setFormData({ ...formData, args: e.target.value })}
                    className="font-mono"
                    placeholder="-y, @anthropic/mcp-server"
                  />
                  </div>
                </div>
              ) : (
                <div>
                  <label className="text-2xs text-muted-foreground uppercase tracking-wider mb-1.5 block">
                    {t('settings:mcp_server_edit.server_url')} *
                  </label>
                  <Input
                  ref={urlInputRef}
                  type="text"
                  {...TECHNICAL_INPUT_PROPS}
                  value={formData.url}
                  onChange={(e) => {
                    clearFieldError('url');
                    setFormData({ ...formData, url: e.target.value });
                  }}
                  aria-invalid={Boolean(fieldErrors.url)}
                  className={cn('font-mono', fieldErrors.url && 'border-destructive focus-visible:ring-destructive')}
                  placeholder={formData.transportType === 'websocket' ? 'ws://localhost:8000' : 'https://api.example.com/mcp'}
                />
                {fieldErrors.url && (
                  <p role="alert" data-testid="new-server-error-url" className="mt-1 text-xs text-destructive">
                    {fieldErrors.url}
                  </p>
                )}
                </div>
              )}

              {/* 高级配置折叠区 */}
              <div className="border border-border/40 rounded-lg overflow-hidden">
                <DsButton variant="ghost" size="sm" onClick={() => setShowAdvanced(!showAdvanced)} className="w-full !justify-between !px-4 !py-3 !rounded-none [@media(pointer:coarse)]:!min-h-11">
                  <span>{t('settings:mcp_server_edit.advanced_config')}</span>
                  {showAdvanced ? <CaretUp className="w-4 h-4" /> : <CaretDown className="w-4 h-4" />}
                </DsButton>

                {showAdvanced && (
                  <div className="px-4 pb-4 space-y-6 border-t border-border/40 pt-4 bg-muted/10">
                    {/* Namespace */}
                    <div>
                      <label className="text-2xs text-muted-foreground uppercase tracking-wider mb-1.5 block">
                        {t('settings:mcp_server_edit.namespace')}
                      </label>
                      <Input
                        value={formData.namespace}
                        onChange={(e) => setFormData({ ...formData, namespace: e.target.value })}
                        className="font-mono"
                        placeholder={t('settings:mcp_server_edit.namespace_placeholder')}
                      />
                    </div>

                    {/* API Key */}
                    <div>
                      <label className="text-2xs text-muted-foreground uppercase tracking-wider mb-1.5 block">
                        {t('settings:mcp_server_edit.api_key')}
                      </label>
                      <ApiKeyField
                        value={formData.apiKey}
                        onChange={(e) => setFormData({ ...formData, apiKey: e.target.value })}
                        placeholder={t('settings:mcp_server_edit.api_key_placeholder')}
                        inputClassName="font-mono"
                        revealed={showApiKey}
                        canReveal={formData.apiKey.trim().length > 0}
                        onToggle={() => setShowApiKey(!showApiKey)}
                        showLabel={t('common:securePassword.showPassword')}
                        hideLabel={t('common:securePassword.hidePassword')}
                      />
                    </div>

                    {/* 环境变量 */}
                    <div>
                      <div className="flex items-center justify-between mb-3">
                        <label className="text-2xs text-muted-foreground uppercase tracking-wider">
                          {t('settings:mcp_server_edit.env_vars')}
                        </label>
                        <DsButton variant="ghost" size="sm" onClick={addEnvRow} className="text-primary hover:text-primary/80 !h-auto !p-0 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!px-2">
                          + {t('settings:mcp_server_edit.add')}
                        </DsButton>
                      </div>
                      {envEntries.length === 0 ? (
                        <div className="text-xs text-muted-foreground py-2 italic">{t('settings:mcp_server_edit.no_env_vars')}</div>
                      ) : (
                        <div className="space-y-2">
                          {envEntries.map(([key, value], envIdx) => (
                            <div key={`new-env-${envIdx}`} className="flex items-center gap-2">
                              <Input
                                value={key}
                                onChange={(e) => updateEnvKey(key, e.target.value)}
                                className="flex-1 text-xs font-mono"
                                placeholder={t('settings:placeholders.env_key')}
                              />
                              <span className="text-muted-foreground">=</span>
                              <Input
                                value={value}
                                onChange={(e) => updateEnvValue(key, e.target.value)}
                                className="flex-1 text-xs font-mono"
                                placeholder="value"
                              />
                              <DsButton variant="ghost" size="icon" iconOnly onClick={() => removeEnvRow(key)} className="!h-6 !w-6 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11 hover:text-destructive" aria-label={t('common:remove', { defaultValue: 'Remove' })}>
                                <Trash className="w-3.5 h-3.5" />
                              </DsButton>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              {/* JSON编辑模式 */}
              <div className="space-y-2">
                <div className="text-2xs text-muted-foreground uppercase tracking-wider mb-1">
                  {t('settings:mcp_json_config.label')}
                </div>
                <UnifiedCodeEditor
                  value={jsonInput}
                  onChange={(value) => {
                    setJsonInput(value);
                    setJsonError(null);
                  }}
                  language="json"
                  height="280px"
                  lineNumbers={true}
                  foldGutter={true}
                  highlightActiveLine={true}
                  className="text-sm border border-border/60 rounded-md overflow-hidden"
                />
                {jsonError && (
                  <div className="text-xs text-destructive bg-destructive/10 px-3 py-2 rounded-md border border-destructive/20">
                    {jsonError}
                  </div>
                )}
                <p className="text-2xs text-muted-foreground mt-2">
                  {t('settings:mcp_server_edit.json_hint')}
                </p>
              </div>
            </>
          )}

          {/* 操作按钮 */}
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-border/40">
            <DsButton
              type="button"
              variant="outline"
              size="sm"
              className="[@media(pointer:coarse)]:!min-h-11"
              onClick={onCancel}
              disabled={isSubmitting}
            >
              {t('settings:mcp_server_edit.cancel')}
            </DsButton>
            <DsButton
              type="submit"
              variant="primary"
              size="sm"
              className="[@media(pointer:coarse)]:!min-h-11"
              disabled={isSubmitting}
            >
              {t('settings:mcp_server_edit.create')}
            </DsButton>
          </div>
        </form>
      </div>
    </div>
  );
}
