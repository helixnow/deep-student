import { useLayoutEffect, type MutableRefObject } from 'react';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { AppSelect } from '@/components/ui/app-menu';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/shad/Tabs';
import { ApiKeyField } from '../ApiKeyField';
import { UnifiedCodeEditor } from '@/components/shared/UnifiedCodeEditor';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/shad/Alert';
import { DEFAULT_STDIO_ARGS_PLACEHOLDER } from '../constants';
import { McpEnvironmentEditor, environmentRows } from './McpEnvironmentEditor';
import { useMcpToolSubmit, type McpToolEditorContext } from './useMcpToolSubmit';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';

/** 移动端嵌入式 MCP 工具编辑器的渲染所需的 useMcpEditorSection 作用域值 */
export interface McpToolEditorEmbeddedContext extends McpToolEditorContext {
  closeRightPanel: () => void;
  mcpToolSubmitRef: MutableRefObject<(() => Promise<void>) | null>;
}

export function renderMcpToolEditorEmbedded(ctx: McpToolEditorEmbeddedContext) {
  if (!ctx.mcpToolModal.open) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground">
        <p className="text-sm">{ctx.t('settings:sections.select_tool_to_edit')}</p>
      </div>
    );
  }
  return <McpToolEditorEmbeddedView key={ctx.mcpToolModal.sessionId} {...ctx} />;
}

function McpToolEditorEmbeddedView(ctx: McpToolEditorEmbeddedContext) {
  const { isSmallScreen, t, closeRightPanel, mcpToolSubmitRef, mcpToolModal, setMcpToolModal,
    showMcpApiKey, setShowMcpApiKey } = ctx;
  const {
    saving, errorRef, bindForm, fieldId, fieldProps, fieldError, transportProps,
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

  const handleClose = () => {
    if (saving) return;
    setMcpToolModal(prev => ({ ...prev, open: false, error: null }));
    closeRightPanel();
  };

  // Only the mounted panel may be submitted from the mobile header.
  useLayoutEffect(() => {
    mcpToolSubmitRef.current = handleSubmit;
    return () => { mcpToolSubmitRef.current = null; };
  }, [mcpToolSubmitRef, handleSubmit]);

  return (
    <div ref={bindForm}
      className="flex h-full min-h-0 flex-col bg-background [&_input]:min-h-11"
      style={{
        paddingBottom: 'var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px))',
      }}
    >
      <Tabs aria-busy={saving} ref={node => { node?.toggleAttribute('inert', saving); }} value={mcpToolModal.mode} onValueChange={handleModeChange} className="flex-1 flex flex-col min-h-0 px-4 pt-4">
        <TabsList className="grid h-auto min-h-11 w-full flex-shrink-0 grid-cols-2 rounded-lg bg-muted p-1">
          <TabsTrigger value="form" className="min-h-11 data-[state=active]:bg-background data-[state=active]:shadow-sm">{t('settings:mcp_descriptions.form_mode')}</TabsTrigger>
          <TabsTrigger value="json" className="min-h-11 data-[state=active]:bg-background data-[state=active]:shadow-sm">JSON</TabsTrigger>
        </TabsList>

        <div className="flex-1 overflow-hidden min-h-0 mt-3">
          <TabsContent value="form" className="!mt-0 h-full min-h-0 min-w-0 data-[state=inactive]:hidden">
            <CustomScrollArea className="h-full min-h-0" viewportClassName="pr-2">
              <div className="space-y-4 pb-4">
                <div className="space-y-2">
                  <label htmlFor={`${fieldId}-name`} className="block text-sm font-medium">{t('settings:mcp_server_edit.server_name')} *</label>
                  <Input {...fieldProps('name')} value={draft.name} onChange={e => updateDraft({ name: e.target.value })} placeholder={t('settings:placeholders.server_name')} />
                  {fieldError('name')}
                </div>
                <div className="space-y-2">
                  <label htmlFor={`${fieldId}-id`} className="block text-sm font-medium">ID</label>
                  <Input {...fieldProps('id')} value={draft.id} onChange={e => updateDraft({ id: e.target.value })} placeholder="mcp_filesystem" />
                  {fieldError('id')}
                </div>
                <div className="space-y-2">
                  <label htmlFor={`${fieldId}-transport`} className="block text-sm font-medium">{t('settings:mcp_descriptions.transport_type')}</label>
                  <AppSelect {...transportProps}
                    variant="outline"
                    size="sm"
                    className="w-full min-h-11"
                  />
                </div>

                {transport === 'websocket' && (
                  <div className="space-y-2">
                    <label htmlFor={`${fieldId}-url`} className="block text-sm font-medium">{t('settings:mcp.websocket_url')}</label>
                    <Input {...fieldProps('url')} {...TECHNICAL_INPUT_PROPS} value={draft.url || ''} onChange={e => updateDraft({ url: e.target.value })} placeholder="ws://localhost:8000" />
                    {fieldError('url')}
                  </div>
                )}

                {(transport === 'sse' || transport === 'streamable_http') && (
                  <>
                    <div className="space-y-2">
                      <label htmlFor={`${fieldId}-endpoint`} className="block text-sm font-medium">{transport === 'streamable_http' ? t('settings:mcp_descriptions.http_endpoint_label', 'HTTP Endpoint *') : t('settings:mcp_descriptions.sse_endpoint_label', 'SSE Endpoint *')}</label>
                      <Input {...fieldProps('endpoint')}
                        {...TECHNICAL_INPUT_PROPS}
                        value={draft.endpoint || draft.fetch?.url || ''}
                        onChange={e => updateDraft({ endpoint: e.target.value, fetch: { type: transport, url: e.target.value } })}
                        placeholder={transport === 'streamable_http' ? 'https://api.example.com/mcp/http' : 'https://api.example.com/mcp/sse'}
                      />
                      {fieldError('endpoint')}
                    </div>
                    <div className="space-y-2">
                      <label htmlFor={`${fieldId}-api-key`} className="block text-sm font-medium">{t('settings:mcp.api_key')}</label>
                      <ApiKeyField {...fieldProps('apiKey')}
                        value={draft.apiKey || ''}
                        onChange={e => updateDraft({ apiKey: e.target.value })}
                        placeholder={t('settings:placeholders.api_key')}
                        inputClassName="min-h-11 font-mono"
                        revealed={showMcpApiKey}
                        canReveal={(draft.apiKey || '').trim().length > 0}
                        onToggle={() => setShowMcpApiKey(v => !v)}
                        showLabel={t('common:securePassword.showPassword')}
                        hideLabel={t('common:securePassword.hidePassword')}
                      />
                      {fieldError('apiKey')}
                    </div>
                  </>
                )}

                {transport === 'stdio' && (
                  <>
                    <div className="space-y-2">
                      <label htmlFor={`${fieldId}-command`} className="block text-sm font-medium">{t('settings:mcp_descriptions.command_label')}</label>
                      <Input {...fieldProps('command')}
                        {...TECHNICAL_INPUT_PROPS}
                        value={draft.command || ''}
                        onChange={e => updateDraft({ command: e.target.value })}
                        placeholder={t('settings:mcp_descriptions.command_placeholder', 'npx')}
                      />
                      {fieldError('command')}
                    </div>
                    <div className="space-y-2">
                      <label htmlFor={`${fieldId}-args`} className="block text-sm font-medium">{t('settings:mcp_descriptions.args_label')}</label>
                      <Input id={`${fieldId}-args`}
                        value={argsInput}
                        onChange={e => updateDraft({ args: e.target.value })}
                        placeholder={t('settings:mcp_descriptions.args_placeholder', DEFAULT_STDIO_ARGS_PLACEHOLDER)}
                      />
                    </div>
                    <div className="space-y-2">
                      <label htmlFor={`${fieldId}-cwd`} className="block text-sm font-medium">{t('settings:mcp_descriptions.cwd_label')}</label>
                      <Input id={`${fieldId}-cwd`} value={draft.cwd || ''} onChange={e => updateDraft({ cwd: e.target.value })} placeholder="/Users/you/projects" />
                    </div>
                  </>
                )}

                <div className="space-y-2">
                  <label htmlFor={`${fieldId}-namespace`} className="block text-sm font-medium">{t('settings:mcp.namespace')}</label>
                  <Input id={`${fieldId}-namespace`} value={draft.namespace || ''} onChange={e => updateDraft({ namespace: e.target.value })} placeholder={t('common:optional')} />
                </div>

                <McpEnvironmentEditor rows={envRows} removed={mcpToolModal.removedEnv}
                  onChange={updateEnv} />
              </div>
            </CustomScrollArea>
          </TabsContent>

          <TabsContent value="json" className="!mt-0 h-full min-h-0 min-w-0 data-[state=inactive]:hidden">
            <div className="flex h-full min-h-0 flex-col">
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
            </div>
          </TabsContent>
        </div>
      </Tabs>

      {saving && isSmallScreen && (
        <p role="status" className="shrink-0 px-4 py-2 text-sm text-muted-foreground">{t('common:actions.saving')}</p>
      )}
      {mcpToolModal.error && (
        <Alert variant="destructive" ref={errorRef} tabIndex={-1} aria-describedby={`${fieldId}-error`}
          className="mx-4 mt-2 max-h-[20dvh] !w-auto shrink-0 overflow-auto [overflow-wrap:anywhere]">
          <AlertTitle>{t('common:messages.error.title')}</AlertTitle>
          <AlertDescription id={`${fieldId}-error`}>{mcpToolModal.error}</AlertDescription>
        </Alert>
      )}

      {/* 移动端：保存唯一出口在统一顶栏 Check（P1-7，同模型编辑器），底栏不再重复；桌面右侧面板保留 */}
      {!isSmallScreen && (
      <div className="flex flex-shrink-0 gap-2 border-t border-border px-4 py-3">
        <DsButton variant="ghost" disabled={saving} onClick={handleClose} className="min-h-11 flex-1">{t('common:actions.cancel')}</DsButton>
        <DsButton variant="primary" disabled={saving} onClick={() => void handleSubmit()} className="min-h-11 flex-1">{saving ? t('common:actions.saving') : (isEditing ? t('common:actions.save') : t('common:actions.create'))}</DsButton>
      </div>
      )}
    </div>
  );
}
