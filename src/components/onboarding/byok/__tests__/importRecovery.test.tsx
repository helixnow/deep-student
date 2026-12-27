import { onboardingI18n } from '../../__tests__/onboardingI18n';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalToolImportPanel } from '../ExternalToolImportPanel';
import { QuickByokProvisionerCard } from '../QuickByokProvisionerCard';
import type { ExternalLlmScanReport } from '../externalImportApi';

const { invoke, notify, openDialog, readClipboard, readBrowser } = vi.hoisted(() => ({
  invoke: vi.fn(),
  notify: vi.fn(),
  openDialog: vi.fn(),
  readClipboard: vi.fn(),
  readBrowser: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: openDialog }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ readText: readClipboard }));
vi.mock('@/platform/browser-clipboard', () => ({ readBrowserClipboardText: readBrowser }));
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
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function browserPicker(read: (() => Promise<string>) | null) {
  vi.stubGlobal('__DS_WEBUI__', true);
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementationOnce(function (this: HTMLInputElement) {
    if (!read) {
      this.dispatchEvent(new Event('cancel'));
      return;
    }
    Object.defineProperty(this, 'files', { value: [{ text: read }] });
    fireEvent.change(this);
  });
}

const choose = () => screen.getByTestId('external-import-pick-file-btn');
const keyTab = () => screen.getByRole('radio', { name: '粘贴密钥' });
const confirm = () => screen.getByTestId('external-import-confirm-btn');
const probe = () => screen.getByTestId('external-probe-same');
const rescan = () => screen.getByTestId('external-import-rescan-btn');
const paste = () => screen.getByTestId('external-import-paste-textarea');

describe('external import preview lifecycle (offline IPC)', () => {
  beforeEach(() => {
    notify.mockReset();
    openDialog.mockReset();
    readClipboard.mockReset();
    readBrowser.mockReset();
    invoke.mockReset().mockImplementation(async (cmd) => {
      if (cmd === 'scan_external_llm_configs') return report('A');
      if (cmd === 'plugin:clipboard-manager|read_text') throw new Error('private fixture detail');
      if (cmd === 'import_external_llm_configs') return imported;
      return [];
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['browser', 'desktop', 'clipboard'] as const)(
    'retires the preview after a failed %s read without disclosing details or scanning a fallback',
    async source => {
      const error = new Error('private fixture detail');
      if (source === 'browser') browserPicker(async () => { throw error; });
      if (source === 'desktop') {
        await onboardingI18n.changeLanguage('en-US');
        openDialog.mockRejectedValueOnce(error);
      }
      if (source === 'clipboard') {
        readClipboard.mockRejectedValueOnce(error);
        readBrowser.mockRejectedValueOnce(error);
      }
      render(<ExternalToolImportPanel initialTextInput="{}" />);
      await screen.findByText('model-A');
      fireEvent.click(source === 'clipboard' ? screen.getByRole('button', { name: '读取剪贴板' }) : choose());
      expect(await screen.findByRole('alert')).toHaveTextContent(source === 'desktop'
        ? 'Could not read the source. Select a file again or paste the configuration.'
        : '读取失败。请重新选择文件或手动粘贴。');
      expect(screen.queryByText(/private fixture detail/)).toBeNull();
      expect(screen.queryByTestId('external-import-confirm-btn')).toBeNull();
      expect(screen.queryByTestId('external-import-candidate-list')).toBeNull();
      expect(invoke).toHaveBeenCalledTimes(source === 'clipboard' ? 2 : 1);
      if (source === 'clipboard') {
        expect(invoke).toHaveBeenCalledWith('plugin:clipboard-manager|read_text');
        expect(readBrowser).toHaveBeenCalledOnce();
      }
      expect(notify).not.toHaveBeenCalled();
      invoke.mockResolvedValueOnce(report('B'));
      fireEvent.click(screen.getByTestId('external-import-parse-btn'));
      await screen.findByText('model-B');
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(confirm());
      expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({ sessionId: 'B' }));
    },
  );

  it.each([null, ''])('distinguishes an unavailable browser clipboard from empty text (%j)', async value => {
    vi.stubGlobal('__DS_WEBUI__', true);
    readClipboard.mockResolvedValueOnce('');
    readBrowser.mockResolvedValueOnce(value);
    render(<ExternalToolImportPanel initialTextInput="{}" />);
    await screen.findByText('model-A');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '读取剪贴板' })); });
    expect(readClipboard).not.toHaveBeenCalled();
    expect(readBrowser).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledTimes(1);
    if (value === null) {
      expect(screen.getByRole('alert')).toHaveTextContent('读取失败');
      expect(screen.queryByTestId('external-import-confirm-btn')).toBeNull();
      expect(notify).not.toHaveBeenCalled();
    } else {
      expect(confirm()).toBeEnabled();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(notify).toHaveBeenCalledWith('info', expect.any(String));
    }
  });

  it.each([
    ['new', '新增', 'success'],
    ['match_builtin', '对齐内置厂商', 'info'],
    ['update', '增量更新', 'warning'],
    ['synced', '已同步', 'muted-foreground'],
  ] as const)('keeps the %s label and key-only warning readable across selection changes', async (status, label, tone) => {
    const preview = report('A');
    preview.candidates[0].syncStatus = status;
    invoke.mockResolvedValueOnce(preview);
    render(<ExternalToolImportPanel />);
    const badge = await screen.findByText(label);
    const row = screen.getByTestId('external-candidate-same');
    const provider = screen.getByRole('checkbox', { name: 'Study A' });
    if (status === 'synced') {
      expect(badge).toHaveClass('text-muted-foreground');
      expect(provider).not.toBeChecked();
      fireEvent.click(provider);
    } else {
      expect(badge.className).toContain(`color-mix(in_srgb,hsl(var(--${tone}))`);
      expect(badge.className).toContain('hsl(var(--foreground))');
    }
    fireEvent.click(screen.getByText('model-A'));
    const hint = screen.getByText(/仅同步该服务商密钥/);
    expect(hint.className).toContain('color-mix(in_srgb,hsl(var(--warning))');
    expect(hint.className).toContain('hsl(var(--foreground))');
    fireEvent.click(provider);
    expect(row.className).not.toMatch(/opacity-/);
    expect(badge).toBeVisible();
    expect(hint).not.toBeInTheDocument();
  });

  it('gives each provider a touch label separate from its model controls', async () => {
    render(<ExternalToolImportPanel />);
    await screen.findByText('model-A');
    const provider = screen.getByRole('checkbox', { name: 'Study A' });
    const modelA = screen.getByRole('checkbox', { name: /model-A/ });
    const target = provider.closest('label')!;
    expect(target.control).toBe(provider);
    for (const checkbox of [provider, modelA]) {
      expect(checkbox).toHaveClass(
        '[&_[data-radix-checkbox-indicator]]:text-primary-foreground',
        'data-[state=unchecked]:!border-muted-foreground',
        'focus-visible:!ring-ring',
      );
    }
    expect(screen.getByRole('switch')).toHaveClass('data-[state=unchecked]:!bg-muted-foreground');
    expect(target).toHaveClass(
      'native-touch-target',
      '[@media(pointer:coarse)]:min-w-[var(--touch-target-size)]',
      '[@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
    );
    expect(target).not.toContainElement(modelA);
    expect(target).not.toContainElement(probe());
    fireEvent.click(target);
    expect(provider).not.toBeChecked();
    expect(modelA).toBeChecked();
    expect(confirm()).toBeDisabled();
    fireEvent.click(target);
    fireEvent.click(screen.getByText('model-A'));
    expect(provider).toBeChecked();
    expect(modelA).not.toBeChecked();
    await act(async () => { fireEvent.click(confirm()); });
    expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({
      sessionId: 'A', selections: [{ candidateId: 'same', selectedModelIds: [] }],
    }));
  });

  it.each(['model', 'vendor', 'slots', 'probe'] as const)(
    'waits for a fresh confirmation when the same batch changes %s',
    async change => {
      const importing = vi.fn();
      render(<ExternalToolImportPanel onImportingChange={importing} />);
      await screen.findByText('model-A');
      const control = change === 'slots' ? screen.getByRole('switch')
        : change === 'probe' ? probe()
        : screen.getByRole('checkbox', { name: change === 'vendor' ? 'Study A' : /model-A/ });
      const button = confirm();
      await act(async () => { control.click(); button.click(); button.click(); });
      expect(importing).not.toHaveBeenCalled();
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'import_external_llm_configs')).toHaveLength(0);
      if (change === 'vendor') {
        expect(confirm()).toBeDisabled();
        fireEvent.click(screen.getByRole('checkbox', { name: 'Study A' }));
      }
      await act(async () => { fireEvent.click(confirm()); });
      expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({
        sessionId: 'A',
        autoAssignEmptySlots: change !== 'slots',
        selections: [{ candidateId: 'same', selectedModelIds:
          change === 'model' ? [] : change === 'probe' ? null : ['model-A'] }],
      }));
    },
  );

  it('uses the latest completion callback when the selection has not changed', async () => {
    const oldCallback = vi.fn();
    const currentCallback = vi.fn();
    const view = render(<ExternalToolImportPanel onImported={oldCallback} />);
    await screen.findByText('model-A');
    const button = confirm();
    await act(async () => {
      view.rerender(<ExternalToolImportPanel onImported={currentCallback} />);
      button.click();
    });
    expect(oldCallback).not.toHaveBeenCalled();
    expect(currentCallback).toHaveBeenCalledOnce();
  });

  it('cancels a queued confirmation when a new file picker opens and immediately cancels', async () => {
    openDialog.mockResolvedValueOnce(null);
    render(<ExternalToolImportPanel />);
    await screen.findByText('model-A');
    await act(async () => { confirm().click(); choose().click(); });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(confirm()).toBeEnabled();
    await act(async () => { fireEvent.click(confirm()); });
    expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({ sessionId: 'A' }));
  });

  it('observes the outer card trigger before its effect launches the new scan', async () => {
    const completed = vi.fn();
    const view = render(<QuickByokProvisionerCard mode="settings" externalImportTriggerSeq={1} onExternalImported={completed} />);
    await screen.findByText('model-A');
    const button = confirm();
    invoke.mockResolvedValueOnce(report('B'));
    await act(async () => {
      React.startTransition(() => {
        view.rerender(<QuickByokProvisionerCard mode="settings" externalImportTriggerSeq={2} onExternalImported={completed} />);
      });
      button.click();
    });
    await screen.findByText('model-B');
    expect(completed).not.toHaveBeenCalled();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'import_external_llm_configs')).toHaveLength(0);
    await act(async () => { fireEvent.click(confirm()); });
    expect(completed).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({ sessionId: 'B' }));
  });

  it.each(['trigger', 'text', 'transition'] as const)(
    'discards the old confirmation when the parent replaces the source (%s)',
    async change => {
      const importing = vi.fn();
      const view = render(<ExternalToolImportPanel initialTextInput="{}" onImportingChange={importing} />);
      await screen.findByText('model-A');
      const button = confirm();
      invoke.mockResolvedValueOnce(report('B'));
      const replace = () => view.rerender(
        <ExternalToolImportPanel
          initialTextInput={change === 'trigger' ? '{}' : '[]'}
          triggerSeq={change === 'text' ? 0 : 1}
          onImportingChange={importing}
        />,
      );
      await act(async () => {
        if (change === 'transition') React.startTransition(replace);
        else replace();
        button.click();
      });
      await screen.findByText('model-B');
      expect(importing).not.toHaveBeenCalled();
      expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['scan_external_llm_configs', 'scan_external_llm_configs']);
      await act(async () => { fireEvent.click(confirm()); });
      expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({ sessionId: 'B' }));
    },
  );

  it('submits once when two confirm clicks arrive before the disabled state renders', async () => {
    const pending = deferred<typeof imported>();
    const importing = vi.fn();
    invoke.mockResolvedValueOnce(report('A')).mockReturnValueOnce(pending.promise);
    render(<ExternalToolImportPanel onImportingChange={importing} />);
    await screen.findByText('model-A');
    const button = confirm();
    act(() => { button.click(); button.click(); });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(importing.mock.calls).toEqual([[true]]);
    expect(button).toBeDisabled();
    await act(async () => { pending.resolve(imported); });
    expect(importing.mock.calls).toEqual([[true], [false]]);
  });

  it.each(['resolve', 'reject'])('unlocks a newer preview after a stale import settles (%s)', async outcome => {
    const pending = deferred<typeof imported>();
    const props = { onImportingChange: vi.fn(), onImported: vi.fn() };
    invoke.mockResolvedValueOnce(report('A')).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(report('B'));
    const view = render(<ExternalToolImportPanel {...props} />);
    await screen.findByText('model-A');
    fireEvent.click(confirm());
    view.rerender(<ExternalToolImportPanel {...props} initialTextInput="{}" triggerSeq={1} />);
    await screen.findByText('model-B');
    expect(confirm()).toBeDisabled();
    await act(async () => {
      if (outcome === 'resolve') pending.resolve(imported);
      else pending.reject(new Error('stale import'));
    });
    expect(confirm()).toBeEnabled();
    expect(props.onImportingChange.mock.calls).toEqual([[true], [false]]);
    expect(props.onImported).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { fireEvent.click(confirm()); });
    expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({ sessionId: 'B' }));
    expect(props.onImported).toHaveBeenCalledOnce();
  });

  it.each(['scan', 'picker'])('keeps the latest scan actionable when a batched picker cancels (%s first)', async first => {
    const pendingScan = deferred<ExternalLlmScanReport>();
    const picker = deferred<string | null>();
    invoke.mockResolvedValueOnce(report('A')).mockReturnValueOnce(pendingScan.promise);
    openDialog.mockReturnValueOnce(picker.promise);
    render(<ExternalToolImportPanel initialTextInput="{}" />);
    await screen.findByText('model-A');
    act(() => {
      screen.getByTestId('external-import-parse-btn').click();
      choose().click();
    });
    expect(choose()).toHaveAttribute('aria-busy', 'true');
    if (first === 'scan') {
      await act(async () => { pendingScan.resolve(report('B')); });
      expect(confirm()).toBeDisabled();
      await act(async () => { picker.resolve(null); });
    } else {
      await act(async () => { picker.resolve(null); });
      await act(async () => { pendingScan.resolve(report('B')); });
    }
    expect(screen.getByText('model-B')).toBeInTheDocument();
    expect(confirm()).toBeEnabled();
    await act(async () => { fireEvent.click(confirm()); });
    expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({ sessionId: 'B' }));
  });

  it('resumes a paused edit only once when a second picker cancels', async () => {
    const first = deferred<string | null>();
    openDialog.mockReturnValueOnce(first.promise).mockResolvedValueOnce(null);
    invoke.mockResolvedValueOnce(report('A')).mockResolvedValueOnce(report('B'));
    render(<ExternalToolImportPanel initialTextInput="{}" />);
    await screen.findByText('model-A');
    vi.useFakeTimers();
    try {
      fireEvent.change(paste(), { target: { value: ' [] ' } });
      fireEvent.click(choose());
      await act(async () => { vi.advanceTimersByTime(500); });
      expect(invoke).toHaveBeenCalledTimes(1);
      await act(async () => { fireEvent.click(choose()); });
      await act(async () => { first.resolve('stale.json'); });
      await act(async () => { vi.advanceTimersByTime(500); });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke).toHaveBeenLastCalledWith('scan_external_llm_configs', { textInput: '[]', filePath: null });
      expect(paste()).toHaveValue(' [] ');
      expect(screen.getByText('model-B')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['browser', 'desktop'] as const)('keeps manual choices when the %s picker is cancelled', async source => {
    if (source === 'browser') browserPicker(null);
    else openDialog.mockResolvedValueOnce(null);
    render(<ExternalToolImportPanel />);
    await screen.findByText('model-A');
    const modelA = screen.getByRole('checkbox', { name: /model-A/ });
    fireEvent.click(modelA);
    await act(async () => { fireEvent.click(choose()); });
    expect(modelA).not.toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(confirm()).toBeEnabled();
    fireEvent.click(confirm());
    expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({
      sessionId: 'A', selections: [{ candidateId: 'same', selectedModelIds: [] }],
    }));
  });

  it('blocks confirmation during a file read and ignores its late failure after a newer scan', async () => {
    const pending = deferred<string>();
    browserPicker(() => pending.promise);
    const cancel = vi.fn();
    invoke.mockResolvedValueOnce(report('A')).mockResolvedValueOnce(report('B'));
    render(<ExternalToolImportPanel onCancel={cancel} />);
    await screen.findByText('model-A');
    fireEvent.click(screen.getByRole('button', { name: '选择配置文件' }));
    expect(choose()).toHaveAttribute('aria-busy', 'true');
    expect(confirm()).toBeDisabled();
    expect(screen.getByRole('button', { name: '取消' })).toBeEnabled();
    fireEvent.click(confirm());
    expect(invoke).toHaveBeenCalledTimes(1);
    fireEvent.click(rescan());
    await screen.findByText('model-B');
    await act(async () => { pending.reject(new Error('late read')); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(choose()).toHaveAttribute('aria-busy', 'false');
    fireEvent.click(confirm());
    expect(invoke).toHaveBeenCalledWith('import_external_llm_configs', expect.objectContaining({ sessionId: 'B' }));
  });

  it('does not restore a preview from an older file after the newer dialog fails', async () => {
    const pending = deferred<string>();
    openDialog.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('dialog failed'));
    render(<ExternalToolImportPanel />);
    await screen.findByText('model-A');
    fireEvent.click(choose());
    fireEvent.click(choose());
    await screen.findByRole('alert');
    await act(async () => { pending.resolve('older.json'); });
    expect(screen.queryByTestId('external-import-confirm-btn')).toBeNull();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('sends an empty browser file as an explicit scan', async () => {
    browserPicker(async () => '');
    invoke.mockResolvedValueOnce(report('A')).mockRejectedValueOnce(new Error('empty'));
    render(<ExternalToolImportPanel />);
    await screen.findByText('model-A');
    fireEvent.click(choose());
    expect(await screen.findByRole('alert')).toHaveTextContent('未能读取配置');
    expect(invoke).toHaveBeenCalledWith('scan_external_llm_configs', { textInput: '', filePath: null });
    expect(screen.queryByTestId('external-import-confirm-btn')).toBeNull();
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
    expect(screen.getByText('New')).toHaveClass(
      '[color:color-mix(in_srgb,hsl(var(--success))_55%,hsl(var(--foreground)))]',
    );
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
