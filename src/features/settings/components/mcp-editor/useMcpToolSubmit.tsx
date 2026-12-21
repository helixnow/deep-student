import { useCallback, useId, useLayoutEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { isMobilePlatform } from '@/utils/platform';
import type { McpToolConfig, UseMcpEditorSectionDeps } from '../hookDepsTypes';
import type { McpEnvRemoval, McpEnvRow, McpFormFieldErrors, McpToolModalState } from './types';
import { prepareToolSave, switchToolMode } from './mcpToolDraft';
import { saveMcpToolChange } from './mcpToolStorage';

export type McpToolSaveScope = {
  pending?: McpToolModalState;
  focus?: { sessionId: number; field: string; start: number; end: number };
  active?: McpToolModalState;
  closePanel?: () => void;
};

export interface McpToolEditorContext extends Pick<UseMcpEditorSectionDeps, 'config' | 'setConfig' | 'isSmallScreen' | 't'> {
  mcpToolModal: McpToolModalState;
  tools?: McpToolConfig[];
  setMcpToolModal: Dispatch<SetStateAction<McpToolModalState>>;
  showMcpApiKey: boolean;
  setShowMcpApiKey: Dispatch<SetStateAction<boolean>>;
  refreshSnapshots: (options?: { reload?: boolean }) => Promise<void>;
  toolSaveScope?: MutableRefObject<McpToolSaveScope>;
  closeRightPanel?: () => void;
}

// The two layouts unmount each other. Only the currently open editor may
// receive a validation error or close its panel when an async save completes.
export function useMcpToolSubmit(ctx: McpToolEditorContext) {
  const { config, t, mcpToolModal: state, setMcpToolModal, refreshSnapshots, closeRightPanel } = ctx;
  const local = useRef<McpToolSaveScope>({});
  const scope = (ctx.toolSaveScope ?? local).current;
  const formRef = useRef<HTMLDivElement | null>(null);
  const fieldId = useId();
  const fieldErrors = state.fieldErrors ?? {};
  const saving = Boolean(state.saving);
  const errorRef = useRef<HTMLDivElement>(null);
  const wasSaving = useRef(saving);
  useLayoutEffect(() => {
    if (wasSaving.current && !saving && state.error) errorRef.current?.focus();
    wasSaving.current = saving;
  }, [saving, state.error]);
  useLayoutEffect(() => {
    scope.active = state;
    scope.closePanel = closeRightPanel;
    return () => {
      scope.active = undefined;
      scope.closePanel = undefined;
    };
  }, [scope, state, closeRightPanel]);

  // The modal portal mounts after its parent. Capture the previous input
  // before detaching and restore only when that same draft gets a new layout.
  const sessionId = state.sessionId;
  const bindForm = useCallback((node: HTMLDivElement | null) => {
    const previous = formRef.current;
    formRef.current = node;
    if (sessionId == null) return;
    if (!node) {
      const active = document.activeElement;
      if (!(active instanceof HTMLInputElement) || !previous?.contains(active)) return;
      const field = active.dataset.envField ?? active.id.slice(fieldId.length + 1);
      if (!field) return;
      scope.focus = { sessionId, field, start: active.selectionStart ?? 0, end: active.selectionEnd ?? 0 };
      return;
    }
    const focus = scope.focus;
    scope.focus = undefined;
    if (!focus || sessionId !== focus.sessionId || document.activeElement !== document.body) return;
    const target = Array.from(node.querySelectorAll('input')).find(input =>
      input.dataset.envField === focus.field || input.id === `${fieldId}-${focus.field}`);
    if (!target) return;
    target.focus();
    // A pending IME commit can update the controlled value once more in
    // this React commit, which moves the caret to the end.
    queueMicrotask(() => {
      if (document.activeElement === target) target.setSelectionRange(focus.start, focus.end);
    });
  }, [fieldId, scope, sessionId]);

  const fieldProps = (field: keyof McpFormFieldErrors) => ({
    id: `${fieldId}-${field === 'apiKey' ? 'api-key' : field}`,
    'aria-invalid': Boolean(fieldErrors[field]),
    'aria-describedby': fieldErrors[field] ? `${fieldId}-error-${field}` : undefined,
  });
  const fieldError = (field: keyof McpFormFieldErrors) => fieldErrors[field] && (
    <p id={`${fieldId}-error-${field}`} role="alert" data-testid={`mcp-modal-error-${field}`} className="text-xs text-destructive">
      {fieldErrors[field]}
    </p>
  );
  const focusField = (field: keyof McpFormFieldErrors) => {
    const input = field === 'env'
      ? formRef.current?.querySelector<HTMLInputElement>('fieldset input[aria-invalid="true"]')
      : document.getElementById(fieldProps(field).id);
    input?.focus();
    input?.scrollIntoView?.({ block: 'nearest' });
  };

  const handleModeChange = (value: string) => {
    if (saving || state.mode === value) return;
    const next = switchToolMode({ ...state, fieldErrors: undefined }, value, t);
    if (next.mode !== state.mode) ctx.setShowMcpApiKey(false);
    setMcpToolModal(next);
    if (next.mode === state.mode) {
      if (state.mode === 'form') focusField('env');
      else formRef.current?.querySelector<HTMLElement>('.cm-content')?.focus();
    }
  };

  const handleSubmit = async () => {
    if (saving || scope.active !== state) return;
    if (scope.pending) {
      if (scope.pending.sessionId === state.sessionId) return;
      setMcpToolModal(prev => ({ ...prev, error: t('settings:mcp_errors.save_in_progress') }));
      return;
    }
    const result = prepareToolSave(state, ctx.tools ?? config.mcpTools ?? [], t);
    if ('error' in result) {
      const fields = result.fields;
      setMcpToolModal(prev => ({
        ...prev, fieldErrors: fields, error: fields ? fields.env ?? null : result.error,
      }));
      if (fields) focusField(Object.keys(fields)[0] as keyof McpFormFieldErrors);
      else if (state.mode === 'json') formRef.current?.querySelector<HTMLElement>('.cm-content')?.focus();
      return;
    }
    scope.pending = state;
    setMcpToolModal(prev => ({ ...prev, saving: true, fieldErrors: undefined, error: null }));
    const current = () => scope.active?.open && scope.active.sessionId === state.sessionId;
    try {
      await saveMcpToolChange(ctx, result);
    } catch (error) {
      if (current()) {
        const message = `${t('settings:mcp_descriptions.save_failed')}: ${getErrorMessage(error)}`;
        setMcpToolModal(prev => ({ ...prev, saving: false, error: message }));
      }
      return;
    } finally {
      scope.pending = undefined;
    }
    if (current()) {
      setMcpToolModal(prev => ({ ...prev, saving: false, open: false, error: null }));
      scope.closePanel?.();
      showGlobalNotification('success', t('common:mcp_tool_saved'));
    }
    try {
      await refreshSnapshots({ reload: true });
    } catch (error) {
      showGlobalNotification('warning', t('settings:mcp_descriptions.refresh_failed', { error: getErrorMessage(error) }));
    }
  };

  const updateDraft = (patch: Partial<McpToolModalState['draft']>) => {
    setMcpToolModal(prev => {
      if (!prev.open || prev.saving || prev.sessionId !== state.sessionId) return prev;
      const errors = { ...prev.fieldErrors };
      for (const field of Object.keys(errors)) {
        if (field in patch || (patch.transportType && field !== 'name' && field !== 'id')) {
          delete errors[field as keyof McpFormFieldErrors];
        }
      }
      return { ...prev, draft: { ...prev.draft, ...patch }, fieldErrors: errors, error: null };
    });
  };
  const updateEnv = (envRows: McpEnvRow[], removedEnv?: McpEnvRemoval) => {
    setMcpToolModal(prev => {
      if (!prev.open || prev.saving || prev.mode !== 'form' || prev.sessionId !== sessionId) return prev;
      return { ...prev, envRows, removedEnv, error: null };
    });
  };

  const transportProps = {
    id: `${fieldId}-transport`,
    ariaLabel: t('settings:mcp_descriptions.transport_type'),
    value: state.draft.transportType,
    options: [
      ...(!isMobilePlatform() || state.draft.transportType === 'stdio'
        ? [{ value: 'stdio', label: t('settings:mcp.transport.stdio') }] : []),
      { value: 'websocket', label: t('settings:mcp.transport.websocket') },
      { value: 'sse', label: t('settings:mcp.transport.sse') },
      { value: 'streamable_http', label: t('settings:mcp.transport.streamable_http') },
    ],
    onValueChange(value: string) {
      const transportType = value as McpToolModalState['draft']['transportType'];
      const url = state.draft.endpoint ?? state.draft.fetch?.url ?? '';
      updateDraft({
        transportType,
        fetch: transportType === 'sse' || transportType === 'streamable_http' ? { type: transportType, url } : undefined,
      });
    },
  };

  return {
    saving, formRef, errorRef, bindForm, fieldId, fieldProps, fieldError, fieldErrors, transportProps,
    handleSubmit, handleModeChange, updateDraft, updateEnv,
  };
}
