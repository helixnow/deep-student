import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SettingsMcpPolicyDialog } from '../SettingsMcpPolicyDialog';
import type { McpPolicyModalState } from '../mcp-editor/types';
import { renderMcpPolicyEditorEmbedded } from '../mcp-editor/McpPolicyEditorEmbedded';

vi.mock('@/components/UnifiedModal', () => ({
  default: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));

it('gives both policy forms distinct names and label targets even when rendered together', () => {
  const t = ((key: string) => key) as never;
  const policy = {
    open: true, advertiseAll: false, whitelist: '', blacklist: '',
    timeoutMs: 15000, rateLimit: 10, cacheMax: 100, cacheTtlMs: 300000,
  };
  render(
    <>
      <SettingsMcpPolicyDialog open isSmallScreen={false} policy={policy} setPolicy={vi.fn()}
        invoke={null} setConfig={vi.fn()} t={t} />
      {renderMcpPolicyEditorEmbedded({
        mcpPolicyModal: policy, setMcpPolicyModal: vi.fn(), setConfig: vi.fn(), isSmallScreen: true,
        closeRightPanel: vi.fn(), mcpPolicySaveRef: { current: null }, t,
      })}
    </>,
  );
  const ids = new Set<string>();
  for (const prefix of ['mcp_policy', 'mcp_descriptions']) {
    for (const field of ['whitelist', 'blacklist', 'timeout', 'rate_limit', 'cache_max', 'cache_ttl']) {
      const name = 'settings:' + prefix + '.' + field + '_label';
      const role = field.endsWith('list') ? 'textbox' : 'spinbutton';
      const input = screen.getByRole(role, { name });
      expect(screen.getByLabelText(name)).toBe(input);
      expect(input.id).toBeTruthy();
      ids.add(input.id);
    }
  }
  expect(ids.size).toBe(12);
});

it('keeps valid scientific notation intact and blocks invalid policy values without silently clamping', () => {
  const setConfig = vi.fn();
  const policy = {
    open: true, advertiseAll: false, whitelist: '', blacklist: '',
    timeoutMs: 15000, rateLimit: 10, cacheMax: 100, cacheTtlMs: 300000,
  };
  function EditablePolicy() {
    const [draft, update] = React.useState<McpPolicyModalState>(policy);
    return <SettingsMcpPolicyDialog open isSmallScreen={false} policy={draft} setPolicy={update}
      invoke={null} setConfig={setConfig} t={((key: string) => key) as never} />;
  }
  render(<EditablePolicy />);
  const input = screen.getByRole('spinbutton', { name: /timeout_label/ });
  const save = screen.getByRole('button', { name: 'common:save' });
  for (const invalid of ['999', '1200.5', '', '9007199254740992']) {
    fireEvent.change(input, { target: { value: invalid } });
    fireEvent.blur(input);
    fireEvent.click(save);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveFocus();
    expect(setConfig).not.toHaveBeenCalled();
  }
  fireEvent.change(input, { target: { value: '2e4' } });
  fireEvent.blur(input);
  expect(input).toHaveValue(20000);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  fireEvent.click(save);
  expect(setConfig.mock.calls[0][0]({})).toMatchObject({ mcpTimeoutMs: 20000 });
});

it('preserves the four numeric drafts and validation when moving between policy layouts', () => {
  const setConfig = vi.fn();
  const t = ((key: string) => key) as never;
  function Policy({ small }: { small: boolean }) {
    const [draft, update] = React.useState<McpPolicyModalState>({
      open: true, advertiseAll: false, whitelist: '', blacklist: '',
      timeoutMs: 15000, rateLimit: 10, cacheMax: 500, cacheTtlMs: 300000,
    });
    if (small) return renderMcpPolicyEditorEmbedded({
      mcpPolicyModal: draft, setMcpPolicyModal: update, setConfig, isSmallScreen: true,
      closeRightPanel: vi.fn(), mcpPolicySaveRef: { current: null }, t,
    });
    return <SettingsMcpPolicyDialog open isSmallScreen={false} policy={draft} setPolicy={update}
      invoke={null} setConfig={setConfig} t={t} />;
  }
  const view = render(<Policy small />);
  const inputs = screen.getAllByRole('spinbutton');
  ['2e4', '16', '', '153000'].forEach((value, i) => fireEvent.change(inputs[i], { target: { value } }));
  fireEvent.blur(inputs[2]);
  view.rerender(<Policy small={false} />);
  expect(screen.getAllByRole('spinbutton')[2]).toHaveAttribute('aria-invalid', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'common:save' }));
  expect(setConfig).not.toHaveBeenCalled();
  fireEvent.change(screen.getAllByRole('spinbutton')[2], { target: { value: '222' } });
  view.rerender(<Policy small />);
  expect(screen.getAllByRole('spinbutton').map(e => Number((e as HTMLInputElement).value)))
    .toEqual([20000, 16, 222, 153000]);
  view.rerender(<Policy small={false} />);
  fireEvent.click(screen.getByRole('button', { name: 'common:save' }));
  expect(setConfig.mock.calls[0][0]({})).toMatchObject({
    mcpTimeoutMs: 20000, mcpRateLimit: 16, mcpCacheMax: 222, mcpCacheTtlMs: 153000,
  });
});
