import React, { useState } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { renderMcpToolEditorModal } from '../McpToolEditorModal';
import type { McpToolModalState } from '../types';

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/components/shared/UnifiedCodeEditor', () => ({
  UnifiedCodeEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea data-testid="mock-code-editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

vi.mock('@/mcp/tauriStdioTransport', () => ({
  isTauriStdioSupported: () => true,
}));

function makeInitialState(overrides?: Partial<McpToolModalState['draft']>): McpToolModalState {
  return {
    open: true,
    index: null,
    mode: 'form',
    jsonInput: '{}',
    error: null,
    draft: {
      id: 'mcp_test',
      name: '',
      transportType: 'stdio',
      command: '',
      args: '',
      endpoint: '',
      url: '',
      ...overrides,
    },
  };
}

function ModalHarness({ initial }: { initial: McpToolModalState }) {
  const [modal, setModal] = useState<McpToolModalState>(initial);
  const [showKey, setShowKey] = useState(false);

  return (
    <div>
      <div data-testid="modal-open-flag">{String(modal.open)}</div>
      {renderMcpToolEditorModal({
        config: { mcpTools: [] } as never,
        setConfig: vi.fn(),
        isSmallScreen: false,
        t: ((key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key)) as never,
        mcpToolModal: modal,
        setMcpToolModal: setModal,
        showMcpApiKey: showKey,
        setShowMcpApiKey: setShowKey,
        describeToolCount: () => '0',
        handleMcpTestResult: () => true,
        handleMcpTestError: vi.fn(),
        renderInfoPopover: (label) => <span>{label}</span>,
        refreshSnapshots: vi.fn().mockResolvedValue(undefined),
      })}
    </div>
  );
}

describe('McpToolEditorModal validation and Escape handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows inline error and highlights name & command fields on empty stdio submit', () => {
    render(<ModalHarness initial={makeInitialState({ transportType: 'stdio', name: '', command: '' })} />);

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.create' }));

    expect(screen.getByTestId('mcp-modal-error-name')).toHaveTextContent('settings:validations.enter_tool_name');
    expect(screen.getByTestId('mcp-modal-error-command')).toHaveTextContent('settings:validations.enter_command');
    expect(screen.getByPlaceholderText('settings:placeholders.server_name')).toHaveAttribute('aria-invalid', 'true');
  });

  it('shows inline error and highlights endpoint field on invalid HTTP/SSE URL', () => {
    render(
      <ModalHarness
        initial={makeInitialState({
          transportType: 'streamable_http',
          name: 'Remote MCP',
          endpoint: 'not-a-valid-url',
        })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.create' }));

    expect(screen.getByTestId('mcp-modal-error-endpoint')).toHaveTextContent('settings:validations.invalid_http_url');
    expect(screen.getByPlaceholderText('https://api.example.com/mcp/http')).toHaveAttribute('aria-invalid', 'true');
  });

  it('closes reliably on Escape even when an input has focus', () => {
    render(<ModalHarness initial={makeInitialState({ transportType: 'stdio', name: 'Local' })} />);

    const nameInput = screen.getByPlaceholderText('settings:placeholders.server_name');
    nameInput.focus();
    fireEvent.keyDown(nameInput, { key: 'Escape', bubbles: true });

    expect(screen.getByTestId('modal-open-flag')).toHaveTextContent('false');
  });

  it('uses server_name label key instead of placeholder key and renders block labels above full-width transport select', () => {
    render(<ModalHarness initial={makeInitialState({ transportType: 'streamable_http', name: '' })} />);

    const serverNameLabel = screen.getByText('settings:mcp_server_edit.server_name *');
    expect(serverNameLabel.tagName).toBe('LABEL');
    expect(serverNameLabel).toHaveClass('block');
    expect(screen.queryByText('settings:placeholders.server_name *')).toBeNull();

    const transportLabel = screen.getByText('settings:mcp_descriptions.transport_type');
    expect(transportLabel.tagName).toBe('LABEL');
    expect(transportLabel).toHaveClass('block');

    const transport = screen.getByRole('button', { name: 'settings:mcp_descriptions.transport_type' });
    expect((transportLabel as HTMLLabelElement).control).toBe(transport);
    expect(transport).toHaveClass('w-full');
    expect(transport).toHaveTextContent('settings:mcp.transport.streamable_http');
    expect(transport).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(transportLabel);
    expect(transport).toHaveAttribute('aria-expanded', 'true');
  });
});
