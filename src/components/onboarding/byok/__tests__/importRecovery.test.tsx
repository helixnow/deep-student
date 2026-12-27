import { onboardingI18n } from '../../__tests__/onboardingI18n';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalToolImportPanel } from '../ExternalToolImportPanel';
import { QuickByokProvisionerCard } from '../QuickByokProvisionerCard';
import type { ExternalLlmScanReport } from '../externalImportApi';

const { invoke, notify, readClipboard } = vi.hoisted(() => ({
  invoke: vi.fn(),
  notify: vi.fn(),
  readClipboard: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@/utils/clipboardUtils', () => ({ readTextFromClipboard: readClipboard }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));

const model = (id: string) => ({
  id, label: id, recommended: true, alreadyExists: false, contextWindow: null, maxOutputTokens: null,
});

function report(sessionId: string): ExternalLlmScanReport {
  return {
    sessionId, autoScanSupported: true, skippedNoKeyCount: 0, skippedProxyCount: 0, sources: [],
    candidates: [{
      candidateId: 'same', name: 'Study ' + sessionId, providerType: 'custom',
      apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false,
      baseUrl: 'https://example.invalid', websiteUrl: null, maskedApiKey: '***', extraKeyCount: 0,
      sources: ['paste'], appTypes: [], syncStatus: 'new', matchedVendorId: null,
      matchedVendorName: null, models: [model('model-' + sessionId)],
    }],
  };
}

const imported = {
  importedVendorCount: 1, updatedVendorCount: 0, importedModelCount: 1,
  assignedSlotCount: 1, warnings: [], vendorIds: ['local-provider'],
};

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const keyTab = () => screen.getByRole('radio', { name: '粘贴密钥' });
const confirm = () => screen.getByTestId('external-import-confirm-btn');
const probe = () => screen.getByTestId('external-probe-same');
const rescan = () => screen.getByTestId('external-import-rescan-btn');
const paste = () => screen.getByTestId('external-import-paste-textarea');

describe('external import preview lifecycle (offline IPC)', () => {
  beforeEach(() => {
    notify.mockReset();
    readClipboard.mockReset();
    invoke.mockReset().mockImplementation(async (cmd) => {
      if (cmd === 'scan_external_llm_configs') return report('A');
      if (cmd === 'import_external_llm_configs') return imported;
      return [];
    });
  });

  it('retires the previous import session on failed rescan and lets the learner retry', async () => {
    invoke.mockResolvedValueOnce(report('A')).mockRejectedValueOnce(new Error('private fixture detail'))
      .mockResolvedValueOnce(report('B'));
    render(<ExternalToolImportPanel />);
    await screen.findByText('model-A');
    fireEvent.click(rescan());
    expect(await screen.findByRole('alert')).not.toHaveTextContent('private fixture detail');
    expect(screen.queryByTestId('external-import-confirm-btn')).toBeNull();
    expect(screen.queryByTestId('external-import-empty-state')).toBeNull();
    fireEvent.click(rescan());
    await screen.findByText('model-B');
    fireEvent.click(confirm());
    expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({
      sessionId: 'B', selections: [{ candidateId: 'same', selectedModelIds: ['model-B'] }],
    }));
  });

  it('localizes import errors and the retry result without exposing the host error', async () => {
    await onboardingI18n.changeLanguage('en-US');
    const onCompleted = vi.fn();
    invoke.mockResolvedValueOnce(report('A')).mockRejectedValueOnce(new Error('private fixture detail'));
    render(<QuickByokProvisionerCard mode="onboarding" onCompleted={onCompleted} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Import Tools' }));
    await screen.findByText('model-A');
    expect(screen.getByText('New')).toHaveClass('text-success');
    fireEvent.click(confirm());
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('Import did not finish. Check your selection and try again.');
    expect(error).not.toHaveTextContent('private fixture detail');
    fireEvent.click(confirm());
    const start = await screen.findByRole('button', { name: 'Start Learning' });
    expect(await screen.findByText(/No chat model confirmed yet/)).toBeInTheDocument();
    fireEvent.click(start);
    expect(onCompleted).toHaveBeenCalledWith(expect.objectContaining({
      enabledModelCount: 1, assignedSlotCount: 1, status: 'completed',
    }));
  });

  it('invalidates a pending parse as soon as the text changes, including unstructured edits', async () => {
    const old = deferred<ExternalLlmScanReport>();
    invoke.mockReturnValueOnce(old.promise);
    render(<ExternalToolImportPanel initialTextInput="{}" />);
    fireEvent.change(paste(), { target: { value: 'still editing' } });
    await act(async () => { old.resolve(report('A')); });
    expect(screen.queryByTestId('external-import-candidate-list')).toBeNull();
    expect(screen.getByTestId('external-import-parse-btn')).toBeEnabled();
    expect(screen.queryByTestId('external-import-empty-state')).toBeNull();
  });

  it('does not give the next session the previous probe models or selected checkboxes', async () => {
    const old = deferred<ReturnType<typeof model>[]>();
    invoke.mockResolvedValueOnce(report('A')).mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(report('B'));
    render(<ExternalToolImportPanel />);
    await screen.findByText('model-A');
    fireEvent.click(probe());
    fireEvent.click(rescan());
    await screen.findByText('model-B');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Study B' }));
    await act(async () => { old.resolve([model('old-response')]); });
    expect(screen.queryByText('old-response')).toBeNull();
    expect(screen.getByText('model-B')).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
  });

  it('keeps a manual deselection during model refresh and waits for a stable preview', async () => {
    const pending = deferred<ReturnType<typeof model>[]>();
    invoke.mockResolvedValueOnce(report('A')).mockReturnValueOnce(pending.promise);
    render(<ExternalToolImportPanel />);
    await screen.findByText('model-A');
    fireEvent.click(probe());
    expect(confirm()).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Study A' }));
    await act(async () => { pending.resolve([model('refresh')]); });
    expect(screen.getByRole('checkbox', { name: 'Study A' })).not.toBeChecked();
    expect(confirm()).toBeDisabled();
  });

  it('ignores a late clipboard read after newer edits and keeps cancel accessible on a pending scan', async () => {
    const pending = deferred<string>();
    const scan = deferred<ExternalLlmScanReport>();
    const cancel = vi.fn();
    readClipboard.mockReturnValueOnce(pending.promise);
    invoke.mockResolvedValueOnce(report('A')).mockReturnValueOnce(scan.promise);
    render(<ExternalToolImportPanel initialTextInput="{}" onCancel={cancel} />);
    await screen.findByText('model-A');
    fireEvent.click(screen.getByRole('button', { name: '读取剪贴板' }));
    fireEvent.change(paste(), { target: { value: 'new content' } });
    await act(async () => { pending.resolve('stale fixture'); });
    expect(paste()).toHaveValue('new content');
    fireEvent.click(screen.getByTestId('external-import-parse-btn'));
    expect(screen.getByRole('status')).toHaveTextContent('扫描');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('freezes the submitted selection and does not deliver a late success into another panel', async () => {
    const pending = deferred<typeof imported>();
    const completed = vi.fn();
    invoke.mockResolvedValueOnce(report('A')).mockReturnValueOnce(pending.promise);
    const view = render(<QuickByokProvisionerCard mode="onboarding" onExternalImported={completed} />);
    fireEvent.click(screen.getByRole('radio', { name: '从工具导入' }));
    await screen.findByText('model-A');
    fireEvent.click(confirm());
    expect(keyTab()).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Study A' })).toBeDisabled();
    view.unmount();
    await act(async () => { pending.resolve(imported); });
    expect(completed).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps provider-only imports distinct from chat readiness', async () => {
    const ready = vi.fn();
    invoke.mockResolvedValueOnce(report('A')).mockResolvedValueOnce({
      ...imported, importedModelCount: 0, assignedSlotCount: 0,
    });
    render(<QuickByokProvisionerCard mode="onboarding" onReadyStateChange={ready} />);
    fireEvent.click(screen.getByRole('radio', { name: '从工具导入' }));
    await screen.findByText('model-A');
    fireEvent.click(screen.getByRole('checkbox', { name: /model-A/ }));
    fireEvent.click(confirm());
    await waitFor(() => expect(screen.getByTestId('byok-external-import-summary')).toBeInTheDocument());
    expect(ready).not.toHaveBeenCalledWith(true);
    expect(screen.getByTestId('byok-external-import-summary')).toHaveTextContent('模型设置');
  });

  it('retries a failed import with the same choices and trusts the refreshed model list', async () => {
    const ready = vi.fn();
    invoke.mockResolvedValueOnce(report('A')).mockRejectedValueOnce(new Error('fixture failure'))
      .mockResolvedValueOnce({ ...imported, importedModelCount: 0 })
      .mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'chat', enabled: true, model: 'study-chat' }]);
    render(<QuickByokProvisionerCard mode="onboarding" onReadyStateChange={ready} />);
    fireEvent.click(screen.getByRole('radio', { name: '从工具导入' }));
    await screen.findByText('model-A');
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(confirm());
    expect(await screen.findByRole('alert')).toHaveTextContent('重试');
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(confirm()).toBeEnabled();
    expect(notify).not.toHaveBeenCalled();
    fireEvent.click(confirm());
    await waitFor(() => expect(ready).toHaveBeenCalledWith(true));
    const imports = invoke.mock.calls.filter(([command]) => command === 'import_external_llm_configs');
    expect(imports).toHaveLength(2);
    expect(imports[1]).toEqual(imports[0]);
    expect(imports[1][1]).toMatchObject({ sessionId: 'A', autoAssignEmptySlots: false });
  });
});
