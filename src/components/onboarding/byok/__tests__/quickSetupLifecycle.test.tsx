import { onboardingI18n } from '../../__tests__/onboardingI18n';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addTypedEventListener } from '@/events';
import { QuickByokProvisionerCard } from '../QuickByokProvisionerCard';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const key = 'sk-ant-offline-fictional-fixture';
const input = () => screen.getByTestId('byok-key-input');
const submit = () => screen.getByTestId('byok-submit-button');
const catalog = () => new Response(JSON.stringify({ data: [{ id: 'study-chat' }] }));
const writes = () => invoke.mock.calls.filter(([command]) => command.startsWith('save_'));
function start(fetcher: typeof fetch) {
  const view = render(<QuickByokProvisionerCard mode="onboarding" fetcher={fetcher} />);
  fireEvent.change(input(), { target: { value: key } });
  fireEvent.click(submit());
  return view;
}

async function mockHost(command: string) {
  if (command === 'get_vendor_configs' || command === 'get_model_profiles') return [];
  if (command === 'scan_external_llm_configs') {
    return { sessionId: 'fixture', autoScanSupported: true, sources: [], candidates: [] };
  }
  return null;
}

describe('quick setup requests and durable saves', () => {
  beforeEach(() => { invoke.mockReset().mockImplementation(mockHost); });

  it('moves focus between quick setup and the masked input after a collapse', () => {
    render(<QuickByokProvisionerCard mode="settings" defaultCollapsed />);
    const expand = () => screen.getByTestId('byok-expand-button');
    fireEvent.click(expand());
    expect(input()).toHaveFocus();
    fireEvent.change(input(), { target: { value: key } });
    fireEvent.click(screen.getByRole('button', { name: '显示密钥' }));
    fireEvent.click(screen.getByTestId('byok-collapse-button'));
    expect(expand()).toHaveFocus();
    fireEvent.click(expand());
    expect(input()).toHaveAttribute('type', 'password');
    expect(input()).toHaveFocus();
    expect(writes()).toHaveLength(0);
  });

  it('cancels a slow probe in place and retries without requiring another paste', async () => {
    const fetcher = vi.fn<typeof fetch>().mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(catalog());
    start(fetcher);
    const signal = fetcher.mock.calls[0][1]?.signal;
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(signal?.aborted).toBe(true);
    expect(input()).toHaveValue(key);
    expect(input()).toHaveFocus();
    expect(submit()).toBeEnabled();
    fireEvent.click(submit());
    expect(await screen.findByTestId('byok-chat-only-banner')).toBeInTheDocument();
    expect(writes().map(([command]) => command)).toEqual([
      'save_vendor_configs', 'save_model_profiles', 'save_model_assignments',
    ]);
  });

  it('refreshes the setup progress, role names and result on language changes without saving again', async () => {
    start(async () => catalog());
    const result = await screen.findByTestId('byok-chat-only-banner');
    const roles = screen.getByTestId('byok-slots-grid');
    const steps = screen.getByTestId('byok-progress-stepper');
    expect(roles).toHaveTextContent('日常问答与解题');
    expect(steps).toHaveTextContent('检查可用模型');
    expect(result).toHaveTextContent('关键词搜索');
    const saving = writes();
    await act(async () => { await onboardingI18n.changeLanguage('en-US'); });
    expect(roles).toHaveTextContent('Chat & Problem Solving');
    expect(steps).toHaveTextContent('Check available models');
    expect(result).toHaveTextContent('keyword search');
    for (const node of [roles, steps, result]) expect(node).not.toHaveTextContent(/onboarding:|\{\{|[一-鿿]/);
    expect(writes()).toEqual(saving);
  });

  it.each(['onboarding', 'settings'] as const)(
    'retranslates a failed %s connection on language and resource changes without retrying',
    async mode => {
      const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 403 }));
      render(<QuickByokProvisionerCard mode={mode} fetcher={fetcher} />);
      fireEvent.change(input(), { target: { value: key } });
      fireEvent.click(submit());
      const alert = await screen.findByTestId('byok-error-alert');
      expect(alert).toHaveTextContent('密钥');
      const requests = fetcher.mock.calls.length;
      await act(async () => { await onboardingI18n.changeLanguage('en-US'); });
      expect(alert).toHaveTextContent(mode === 'settings' ? 'HTTP 403' : 'Could not verify');
      expect(alert).not.toHaveTextContent(/[一-鿿]|onboarding:|\{\{/);
      if (mode === 'onboarding') expect(alert).not.toHaveTextContent(/HTTP|403/);

      const path = mode === 'settings' ? 'setup.errors.auth_failed' : 'setup.errors.keyRejected';
      const original = onboardingI18n.getResource('en-US', 'onboarding', path);
      const replace = (message: string) => act(() => {
        onboardingI18n.addResource('en-US', 'onboarding', path, message);
      });
      try {
        replace('Check the key and try again.');
        expect(alert).toHaveTextContent('Check the key and try again.');
      } finally {
        replace(original);
      }
      await act(async () => { await onboardingI18n.changeLanguage('zh-CN'); });
      expect(alert).toHaveTextContent('密钥');
      expect(fetcher).toHaveBeenCalledTimes(requests);
      expect(writes()).toHaveLength(0);
    },
  );

  it('switching entry mode cancels probes even if a mock transport later resolves', async () => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(pending);
    start(fetcher);
    fireEvent.click(screen.getByRole('radio', { name: '从工具导入' }));
    await act(async () => { finish(catalog()); });
    expect(writes()).toHaveLength(0);
    expect(screen.getByTestId('external-tool-import-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(input()).toHaveFocus();
    expect(input()).toHaveValue(key);
    expect(input()).toHaveAttribute('type', 'password');
  });

  it('cannot start a previously cancelled save after exiting during the first read', async () => {
    let finish!: (value: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => { finish = resolve; });
    invoke.mockImplementation((cmd) => cmd === 'get_vendor_configs' ? pending : mockHost(cmd));
    const view = start(async () => catalog());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_model_profiles'));
    view.unmount();
    await act(async () => { finish([]); });
    expect(writes()).toHaveLength(0);
  });

  it('refreshes from storage without broadcasting credentials and guards each setup write', async () => {
    const changed = vi.fn();
    const off = addTypedEventListener('api_configurations_changed', changed);
    try {
      start(async () => catalog());
      await screen.findByTestId('byok-chat-only-banner');
      expect(changed).toHaveBeenCalled();
      for (const [detail] of changed.mock.calls) expect(detail).toBeNull();
      const [provider, models, assignments] = writes().map(([, args]) => args);
      expect(provider.base).toEqual([]);
      expect(models.base).toEqual([]);
      expect(assignments.base.model2_config_id).toBeNull();
      expect(models.resumeVendor.id).toBe(provider.configs[0].id);
      expect(assignments.resumeVendor).toEqual(models.resumeVendor);
    } finally {
      off();
    }
  });

  it('stops after the in-flight provider write if setup closes during persistence', async () => {
    let finish!: () => void;
    const writing = new Promise<void>(resolve => { finish = resolve; });
    invoke.mockImplementation(cmd => cmd === 'save_vendor_configs' ? writing : mockHost(cmd));
    const view = start(async () => catalog());
    await waitFor(() => expect(writes()).toHaveLength(1));
    view.unmount();
    await act(async () => finish());
    expect(writes().map(([command]) => command)).toEqual(['save_vendor_configs']);
  });

  it('preserves changes to assignments made while the model list is being saved', async () => {
    let assignments = { model2_config_id: 'previous', translation_display_mode: 'replace' };
    invoke.mockImplementation(async (command) => {
      if (command === 'get_model_assignments') return { ...assignments };
      if (command === 'save_model_profiles') {
        assignments = { model2_config_id: 'current', translation_display_mode: 'bilingual' };
      }
      return mockHost(command);
    });
    start(async () => catalog());
    await screen.findByTestId('byok-chat-only-banner');
    expect(invoke).toHaveBeenCalledWith('save_model_assignments', expect.objectContaining({
      assignments: expect.objectContaining(assignments),
    }));
  });

  it('keeps an unreadable assignment list from being treated as an empty one', async () => {
    invoke.mockImplementation((cmd) => cmd === 'get_model_assignments' ? Promise.resolve([]) : mockHost(cmd));
    start(async () => catalog());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_model_assignments'));
    expect(writes()).toHaveLength(0);
    expect(screen.getByRole('alert')).toHaveTextContent('重试');
    expect(submit()).toBeEnabled();
  });

  it('prevents repeated form submissions during persistence and re-masks the next key', async () => {
    let finish!: (value: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => { finish = resolve; });
    invoke.mockImplementation((cmd) => cmd === 'get_vendor_configs' ? pending : mockHost(cmd));
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => catalog());
    render(<QuickByokProvisionerCard mode="onboarding" fetcher={fetcher} />);
    fireEvent.change(input(), { target: { value: key } });
    fireEvent.click(screen.getByRole('button', { name: '显示密钥' }));
    fireEvent.click(submit());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_model_profiles'));
    fireEvent.submit(input().closest('form')!);
    await act(async () => { finish([]); });
    await screen.findByTestId('byok-chat-only-banner');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(writes()).toHaveLength(3);
    fireEvent.click(screen.getByTestId('byok-reset-button'));
    expect(input()).toHaveAttribute('type', 'password');
    expect(input()).toHaveFocus();
  });

  it('does not refill a slot deliberately cleared during setup', async () => {
    let userCleared = false;
    invoke.mockImplementation(async (command) => {
      if (command === 'get_model_assignments') return { chat_title_model_config_id: userCleared ? null : 'old' };
      if (command === 'save_model_profiles') userCleared = true;
      return mockHost(command);
    });
    start(async () => catalog());
    await screen.findByTestId('byok-chat-only-banner');
    expect(invoke).toHaveBeenCalledWith('save_model_assignments', expect.objectContaining({
      assignments: expect.objectContaining({ chat_title_model_config_id: null }),
    }));
  });

  it('describes the optional setup and keeps custom address labels tied to their own form', () => {
    render(<>
      <QuickByokProvisionerCard mode="settings" fetcher={vi.fn()} />
      <QuickByokProvisionerCard mode="onboarding" fetcher={vi.fn()} />
    </>);
    for (const toggle of screen.getAllByTestId('byok-toggle-custom-url')) fireEvent.click(toggle);
    const inputs = screen.getAllByTestId('byok-custom-base-url');
    expect(inputs[0].id).not.toBe(inputs[1].id);
    for (const field of inputs) expect(field).toHaveAccessibleName('自定义服务地址（可选）');
    expect(screen.getByRole('heading', { name: /连接 AI 模型服务.*可选/ })).toBeInTheDocument();
  });

  it('allows a fresh import request from settings after a completed quick setup', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => catalog());
    const view = render(<QuickByokProvisionerCard mode="settings" fetcher={fetcher} />);
    fireEvent.change(input(), { target: { value: key } });
    fireEvent.click(submit());
    await screen.findByTestId('byok-chat-only-banner');
    view.rerender(<QuickByokProvisionerCard mode="settings" fetcher={fetcher} externalImportTriggerSeq={1} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('scan_external_llm_configs', expect.anything()));
    expect(screen.queryByTestId('byok-chat-only-banner')).toBeNull();
    expect(screen.getByTestId('external-tool-import-panel')).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
