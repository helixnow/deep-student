import { useCallback, type ReactElement } from 'react';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { cn } from '@/utils/cn';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialogHeader, DsDialogTitle, DsDialogDescription, DsDialogFooter } from '@/components/ui/DsDialog';
import UnifiedModal from '@/components/UnifiedModal';
import { Input } from '@/components/ui/shad/Input';
import { AppSelect } from '@/components/ui/app-menu';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/shad/Tabs';
import { ApiKeyField } from '../ApiKeyField';
import { UnifiedCodeEditor } from '@/components/shared/UnifiedCodeEditor';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/shad/Alert';
import { isTauriStdioSupported } from '@/mcp/tauriStdioTransport';
import { testMcpSseFrontend, testMcpHttpFrontend, testMcpWebsocketFrontend } from '@/mcp/mcpFrontendTester';
import {
  DEFAULT_STDIO_ARGS_PLACEHOLDER,
  resolveSettingsStdioFraming,
} from '../constants';
import { McpEnvironmentEditor, environmentRows } from './McpEnvironmentEditor';
import { useMcpToolSubmit, type McpToolEditorContext } from './useMcpToolSubmit';
import { TauriAPI } from '@/utils/tauriApi';
import { isAndroid } from '@/utils/platform';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';
import { McpOAuthControls } from './McpOAuthControls';
import { normalizeFrontendResult } from './utils';
import type { McpTestResult } from './types';

/** 桌面端 MCP 工具编辑模态的渲染所需的 useMcpEditorSection 作用域值 */
export interface McpToolEditorModalContext extends McpToolEditorContext {
  describeToolCount: (res: McpTestResult | null) => string;
  handleMcpTestResult: (res: McpTestResult | null, failureLabel: string) => boolean;
  handleMcpTestError: (error: unknown, failureLabel: string) => void;
  renderInfoPopover: (label: string, description: string) => ReactElement;
}

export function renderMcpToolEditorModal(ctx: McpToolEditorModalContext) {
  // 移动端使用右侧滑动面板，不渲染模态框
  if (ctx.isSmallScreen) return null;
  if (!ctx.mcpToolModal.open) return null;
  return <McpToolEditorModalView key={ctx.mcpToolModal.sessionId} {...ctx} />;
}

function getEffectiveZIndex(el: Element): number {
  let current: Element | null = el;
  let best = 0;
  while (current && current instanceof HTMLElement) {
    const z = Number.parseInt(window.getComputedStyle(current).zIndex, 10);
    if (Number.isFinite(z) && z > best) {
      best = z;
    }
    current = current.parentElement;
  }
  return best;
}

function hasOpenInnerOverlay(ownDialog: Element | null): boolean {
  if (typeof document === 'undefined') return false;
  if (
    document.querySelector(
      '[data-radix-popper-content-wrapper], [data-state="open"][role="menu"], [data-state="open"][role="listbox"], [role="alertdialog"]:not([data-state="closed"]), [data-wb-apps-open="true"], .cm-tooltip-autocomplete',
    )
  ) {
    return true;
  }
  const ownZ = ownDialog ? getEffectiveZIndex(ownDialog) : 0;
  const dialogs = document.querySelectorAll('[role="dialog"]:not([data-state="closed"])');
  for (const candidate of dialogs) {
    if (ownDialog && (candidate === ownDialog || candidate.contains(ownDialog))) {
      continue;
    }
    if (!ownDialog) {
      if (candidate.getAttribute('aria-modal') !== 'true') return true;
      continue;
    }
    if (ownDialog.contains(candidate)) return true;
    const candidateZ = getEffectiveZIndex(candidate);
    if (candidateZ > ownZ) return true;
    if (
      candidateZ === ownZ &&
      Boolean(ownDialog.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) {
      return true;
    }
  }
  return false;
}

function McpToolEditorModalView(ctx: McpToolEditorModalContext) {
  const { t, mcpToolModal, setMcpToolModal, closeRightPanel, showMcpApiKey, setShowMcpApiKey,
    describeToolCount, handleMcpTestResult, handleMcpTestError, renderInfoPopover } = ctx;
  const {
    saving, formRef, errorRef, fieldErrors, bindForm, fieldId, fieldProps, fieldError, transportProps,
    handleSubmit, handleModeChange, updateDraft, updateEnv,
  } = useMcpToolSubmit(ctx);
  const isEditing = mcpToolModal.index != null;
  const draft = mcpToolModal.draft;
  const transport = draft.transportType ?? 'stdio';
  const envRows = mcpToolModal.envRows ?? environmentRows(draft.env);
  const argsInput = Array.isArray(draft.args)
    ? draft.args.join(', ')
    : typeof draft.args === 'string'
      ? draft.args
      : draft.args != null
        ? String(draft.args)
        : '';

  const handleClose = useCallback(() => {
    if (saving) return;
    setMcpToolModal(prev => ({ ...prev, open: false, error: null }));
    closeRightPanel?.();
  }, [saving, setMcpToolModal, closeRightPanel]);

  // 捕获阶段处理 Escape：确保在 Workbench SettingsAppWindow、输入框或 CodeMirror 聚焦时仍能可靠关闭弹窗，
  // 同时让位给弹窗内已展开的下拉菜单 / Popover / AlertDialog / 应用启动台 / 更高层级模态框 / 代码补全浮层。
  useEventRegistry(
    [
      {
        target: 'window',
        type: 'keydown',
        options: true,
        listener: (event) => {
          const e = event as KeyboardEvent;
          if (e.key !== 'Escape' || e.defaultPrevented || isComposingKeyEvent(e)) return;
          if (saving) return;
          const ownDialog =
            formRef.current?.closest('[role="dialog"], [role="alertdialog"]') ?? null;
          if (hasOpenInnerOverlay(ownDialog)) return;
          e.preventDefault();
          e.stopPropagation();
          handleClose();
        },
      },
    ],
    [handleClose],
  );

  const buildTestHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {};
    const merge = (source?: Record<string, unknown>) => {
      if (!source) return;
      Object.entries(source).forEach(([key, value]) => {
        if (value == null) return;
        headers[key] = typeof value === 'string' ? value : String(value);
      });
    };
    merge(draft.headers as Record<string, string> | undefined);
    return headers;
  };

  const handleTestConnection = async () => {
    try {
      // 改为纯前端体检：不再调用后端 Tauri MCP 测试
      if (transport === 'websocket') {
        const url = (draft.url || '').trim();
        if (!url) {
          showGlobalNotification('error', t('settings:notifications.websocket_url_required'));
          return;
        }
        const fr = await testMcpWebsocketFrontend(url, draft.apiKey || '', buildTestHeaders());
        const res = normalizeFrontendResult(fr);
        if (!handleMcpTestResult(res, t('settings:test_labels.websocket_failed'))) return;
        showGlobalNotification('success', t('settings:mcp_descriptions.test_success', { name: 'WebSocket', toolInfo: describeToolCount(res) }));
      } else if (transport === 'sse' || transport === 'streamable_http') {
        const endpoint = (draft.endpoint || draft.fetch?.url || '').trim();
        if (!endpoint) {
          showGlobalNotification('error', t('settings:notifications.sse_endpoint_required'));
          return;
        }
        const headersForTest = buildTestHeaders();
        const fr = transport === 'streamable_http'
          ? await testMcpHttpFrontend(endpoint, draft.apiKey || '', headersForTest)
          : await testMcpSseFrontend(endpoint, draft.apiKey || '', headersForTest);
        const res = normalizeFrontendResult(fr);
        const failure = transport === 'streamable_http' ? t('settings:test_labels.http_failed') : t('settings:test_labels.sse_failed');
        if (!handleMcpTestResult(res, failure)) return;
        showGlobalNotification('success', t('settings:mcp_descriptions.sse_http_success', { transport: transport === 'streamable_http' ? 'HTTP' : 'SSE', toolCount: describeToolCount(res) }));
      } else {
        // stdio - 检测包管理器环境
        const command = (draft.command || '').trim();
        if (!command) {
          showGlobalNotification('error', t('settings:mcp_descriptions.command_required'));
          return;
        }

        try {
          const check = await TauriAPI.checkPackageManager(command);
          if (!check.detected) {
            showGlobalNotification('info', check.message || t('settings:mcp_descriptions.unrecognized_package_manager'));
            return;
          }

          if (!check.is_available) {
            // 包管理器不可用，显示安装提示
            const hints = check.install_hints?.join('\n') || t('settings:mcp_descriptions.install_env_manually');
            showGlobalNotification('warning', t('settings:mcp_descriptions.package_manager_not_installed', { manager: check.manager_type, hints }));
            return;
          }

          // 包管理器可用，显示成功信息
          showGlobalNotification(
            'success', 
            t('settings:mcp_descriptions.package_manager_ready', { manager: check.manager_type, version: check.version || t('settings:mcp_descriptions.unknown_version') })
          );
        } catch (e) {
          showGlobalNotification('error', t('settings:mcp_descriptions.check_package_manager_failed', { error: e }));
        }
      }
    } catch (error) {
      handleMcpTestError(error, t('settings:messages.connection_test_error'));
    }
  };

  const modalContentClassName = 'flex h-[min(85dvh,720px)] max-h-[min(85dvh,720px)] min-h-0 w-[min(96vw,960px)] flex-col overflow-hidden p-0';

  return (
    <UnifiedModal aria-labelledby={`${fieldId}-title`} isOpen={true} onClose={handleClose} closeOnOverlayClick={false} contentClassName={modalContentClassName}>
      <div ref={bindForm} aria-busy={saving} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <DsDialogHeader>
          <DsDialogTitle id={`${fieldId}-title`}>{isEditing ? t('settings:mcp_descriptions.edit_tool_title') : t('settings:mcp_descriptions.add_tool_title')}</DsDialogTitle>
          <DsDialogDescription>{t('settings:mcp_descriptions.tool_modal_hint')}</DsDialogDescription>
        </DsDialogHeader>
        <Tabs ref={node => { node?.toggleAttribute('inert', saving); }} value={mcpToolModal.mode} onValueChange={handleModeChange} className="mt-1.5 flex flex-1 flex-col justify-start px-3 pb-0 min-h-0">
          <TabsList className="grid w-full grid-cols-2 rounded-lg bg-muted p-1 flex-shrink-0">
          <TabsTrigger value="form" className="data-[state=active]:bg-background data-[state=active]:shadow-sm">{t('settings:mcp_descriptions.form_mode')}</TabsTrigger>
          <TabsTrigger value="json" className="data-[state=active]:bg-background data-[state=active]:shadow-sm">JSON</TabsTrigger>
        </TabsList>
          <div className="mt-1.5 flex-1 overflow-hidden min-h-0">
        <TabsContent value="form" className="!mt-0 h-full min-h-0 min-w-0 data-[state=inactive]:hidden">
          <CustomScrollArea
            className="h-full min-h-0"
            viewportClassName="pr-2"
            trackOffsetTop={8}
            trackOffsetBottom={8}
          >
          <div className="space-y-2">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor={`${fieldId}-name`} className="block text-sm font-medium text-foreground">{t('settings:mcp_server_edit.server_name')} *</label>
              <Input {...fieldProps('name')}
                value={draft.name}
                onChange={e => updateDraft({ name: e.target.value })}
                placeholder={t('settings:placeholders.server_name')}
                className={cn(fieldErrors.name && 'border-destructive focus-visible:ring-destructive')}
              />
              {fieldError('name')}
            </div>
            <div className="space-y-2">
              <label htmlFor={`${fieldId}-id`} className="block text-sm font-medium text-foreground">ID</label>
              <Input {...fieldProps('id')} value={draft.id} onChange={e => updateDraft({ id: e.target.value })} placeholder="mcp_filesystem" />
              {fieldError('id')}
            </div>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor={`${fieldId}-transport`} className="block text-sm font-medium text-foreground">
                {t('settings:mcp_descriptions.transport_type')}
              </label>
              <AppSelect {...transportProps}
                variant="outline"
                size="sm"
                className="w-full"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor={`${fieldId}-namespace`} className="block text-sm font-medium text-foreground">{t('settings:mcp.namespace')}</label>
              <Input id={`${fieldId}-namespace`} value={draft.namespace || ''} onChange={e => updateDraft({ namespace: e.target.value })} placeholder={t('common:optional')} />
            </div>
          </div>

          {transport === 'websocket' && (
            <div className="space-y-2">
              <label htmlFor={`${fieldId}-url`} className="block text-sm font-medium text-foreground">{t('settings:mcp.websocket_url')}</label>
              <Input {...fieldProps('url')}
                {...TECHNICAL_INPUT_PROPS}
                value={draft.url || ''}
                onChange={e => updateDraft({ url: e.target.value })}
                placeholder="ws://localhost:8000"
                className={cn(fieldErrors.url && 'border-destructive focus-visible:ring-destructive')}
              />
              {fieldError('url')}
            </div>
          )}

          {(transport === 'sse' || transport === 'streamable_http') && (
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <label htmlFor={`${fieldId}-endpoint`} className="block text-sm font-medium text-foreground">{transport === 'streamable_http' ? t('settings:mcp_descriptions.http_endpoint_label', 'HTTP Endpoint *') : t('settings:mcp_descriptions.sse_endpoint_label', 'SSE Endpoint *')}</label>
                <Input {...fieldProps('endpoint')}
                  {...TECHNICAL_INPUT_PROPS}
                  value={draft.endpoint || draft.fetch?.url || ''}
                  onChange={e => updateDraft({ endpoint: e.target.value, fetch: { type: transport, url: e.target.value } })}
                  placeholder={transport === 'streamable_http' ? 'https://api.example.com/mcp/http' : 'https://api.example.com/mcp/sse'}
                  className={cn(fieldErrors.endpoint && 'border-destructive focus-visible:ring-destructive')}
                />
                {fieldError('endpoint')}
              </div>
              <div className="space-y-2">
                <label htmlFor={`${fieldId}-api-key`} className="block text-sm font-medium text-foreground">{t('settings:mcp.api_key')}</label>
                <ApiKeyField {...fieldProps('apiKey')}
                  value={draft.apiKey || ''}
                  onChange={e => updateDraft({ apiKey: e.target.value })}
                  placeholder={t('settings:placeholders.api_key')}
                  inputClassName="font-mono"
                  revealed={showMcpApiKey}
                  canReveal={(draft.apiKey || '').trim().length > 0}
                  onToggle={() => setShowMcpApiKey(v => !v)}
                  showLabel={t('common:securePassword.showPassword')}
                  hideLabel={t('common:securePassword.hidePassword')}
                />
                {fieldError('apiKey')}
                <p className="text-xs text-muted-foreground">{t('settings:mcp.oauth.api_key_priority_hint')}</p>
              </div>
            </div>
          )}

          {!isAndroid() && (transport === 'sse' || transport === 'streamable_http') && (
            <McpOAuthControls
              serverId={draft.id}
              resourceUrl={draft.endpoint || draft.fetch?.url || ''}
              hasApiKey={Boolean((draft.apiKey || '').trim())}
              t={t}
              onAuthorized={() => {
                updateDraft({
                  oauth: {
                    client_id: '',
                    auth_url: '',
                    token_url: '',
                    redirect_uri: 'http://127.0.0.1/auth/callback',
                    scopes: [],
                  },
                });
              }}
              onRevoked={() => {
                updateDraft({ oauth: undefined });
              }}
            />
          )}

          {transport === 'stdio' && (
            <div className="space-y-4">
              <div className="space-y-2">
                <label htmlFor={`${fieldId}-command`} className="block text-sm font-medium text-foreground">{t('settings:mcp_descriptions.command_label')}</label>
                <Input {...fieldProps('command')}
                  {...TECHNICAL_INPUT_PROPS}
                  value={draft.command || ''}
                  onChange={e => updateDraft({ command: e.target.value })}
                  placeholder={t('settings:mcp_descriptions.command_placeholder', 'npx')}
                  className={cn(fieldErrors.command && 'border-destructive focus-visible:ring-destructive')}
                />
                {fieldError('command')}
                <p className="text-xs text-muted-foreground">
                  {t('settings:mcp_descriptions.command_hint')}
                </p>
              </div>
              <div className="space-y-2">
                <label htmlFor={`${fieldId}-args`} className="block text-sm font-medium text-foreground">{t('settings:mcp_descriptions.args_label')}</label>
                <Input id={`${fieldId}-args`}
                  value={argsInput}
                  onChange={e => updateDraft({ args: e.target.value })}
                  placeholder={t('settings:mcp_descriptions.args_placeholder', DEFAULT_STDIO_ARGS_PLACEHOLDER)}
                />
                <p className="text-xs text-muted-foreground">
                  {t('settings:mcp_descriptions.args_hint')}
                </p>
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between text-sm font-medium text-foreground">
                  {renderInfoPopover(t('settings:mcp_descriptions.cwd_label'), t('settings:mcp_descriptions.cwd_hint'))}
                </div>
                <Input aria-label={t('settings:mcp_descriptions.cwd_label')} value={draft.cwd || ''} onChange={e => updateDraft({ cwd: e.target.value })} placeholder="/Users/you/projects" />
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between text-sm font-medium text-foreground">
                  {renderInfoPopover(t('settings:mcp_descriptions.framing_label'), t('settings:mcp_descriptions.framing_hint'))}
                </div>
                <AppSelect
                  ariaLabel={t('settings:mcp_descriptions.framing_label')}
                  value={resolveSettingsStdioFraming(draft.framing)}
                  onValueChange={value => updateDraft({ framing: value as 'jsonl' | 'content_length' })}
                  options={[
                    { value: 'jsonl', label: t('settings:mcp.framing.json_lines') },
                    { value: 'content_length', label: 'Content-Length' },
                  ]}
                  variant="outline"
                  size="sm"
                  className="w-full"
                />
              </div>
              {!isTauriStdioSupported() && (
                <Alert variant="warning" style={{ background: 'hsl(var(--warning-bg))', color: 'hsl(var(--warning))', borderColor: 'hsl(var(--warning) / 0.3)' }}>
                  <AlertTitle>{t('settings:mcp_descriptions.stdio_warning_title')}</AlertTitle>
                  <AlertDescription>{t('settings:mcp_descriptions.stdio_warning_desc')}</AlertDescription>
                </Alert>
              )}
            </div>
          )}

          <McpEnvironmentEditor rows={envRows} removed={mcpToolModal.removedEnv}
            onChange={updateEnv} />
          <div className="rounded-lg border bg-muted p-4">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-medium text-foreground">{t('settings:mcp_descriptions.connection_test_title')}</div>
                <p className="mt-1 text-xs text-muted-foreground">{t('settings:mcp_descriptions.connection_test_desc')}</p>
              </div>
              <DsButton variant="outline" onClick={handleTestConnection}>{t('settings:mcp_descriptions.run_test')}</DsButton>
            </div>
          </div>
          </div>
          </CustomScrollArea>
        </TabsContent>
        <TabsContent value="json" className="!mt-0 h-full min-h-0 min-w-0 data-[state=inactive]:hidden">
          <div className="space-y-1.5 flex flex-col h-full">
            <UnifiedCodeEditor
              readOnly={saving}
              ariaLabel={t('settings:mcp_json_config.label')}
              value={mcpToolModal.jsonInput}
              onChange={(value) => setMcpToolModal(prev => ({ ...prev, jsonInput: value, error: null }))}
              language="json"
              height="100%"
              lineNumbers
              foldGutter
              highlightActiveLine
              className="min-h-0 flex-1 rounded-md border border-border [&>.cm-theme]:h-full"
            />
            <p className="text-xs text-muted-foreground">{t('settings:mcp_descriptions.json_mode_hint')}</p>
          </div>
        </TabsContent>
          </div>
        </Tabs>

        {mcpToolModal.error && (
          <Alert variant="destructive" ref={errorRef} tabIndex={-1} aria-describedby={`${fieldId}-error`}
            className="mx-3 mt-1.5 max-h-[20dvh] !w-auto shrink-0 overflow-auto [overflow-wrap:anywhere]">
            <AlertTitle>{t('common:messages.error.title')}</AlertTitle>
            <AlertDescription id={`${fieldId}-error`}>{mcpToolModal.error}</AlertDescription>
          </Alert>
        )}

        <DsDialogFooter>
          <DsButton variant="ghost" size="sm" disabled={saving} onClick={handleClose}>{t('common:actions.cancel')}</DsButton>
          <DsButton size="sm" variant="primary" disabled={saving} onClick={() => void handleSubmit()}>{saving ? t('common:actions.saving') : (isEditing ? t('common:actions.save') : t('common:actions.create'))}</DsButton>
        </DsDialogFooter>
      </div>
    </UnifiedModal>
  );
}
