import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderMcpToolEditorModal } from '../McpToolEditorModal';
import type { McpToolModalState } from '../types';

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/components/shared/UnifiedCodeEditor', () => ({
  UnifiedCodeEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

vi.mock('@/mcp/tauriStdioTransport', () => ({
  isTauriStdioSupported: () => true,
}));

function makeModalState(): McpToolModalState {
  return {
    open: true,
    index: null,
    mode: 'form',
    jsonInput: '{}',
    error: null,
    draft: {
      id: 'mcp_overlay_test',
      name: 'Demo',
      transportType: 'stdio',
      command: 'npx',
      args: '',
      endpoint: '',
      url: '',
    },
  };
}

function Harness() {
  const [modal, setModal] = useState<McpToolModalState>(makeModalState);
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

describe('McpToolEditorModal layered overlay Escape guard', () => {
  afterEach(() => {
    cleanup();
  });

  it('yields Escape to an open alertdialog on top of the modal', () => {
    render(<Harness />);
    const alertDialog = document.createElement('div');
    alertDialog.setAttribute('role', 'alertdialog');
    document.body.appendChild(alertDialog);
    try {
      fireEvent.keyDown(window, { key: 'Escape', bubbles: true });
      expect(screen.getByTestId('modal-open-flag')).toHaveTextContent('true');
    } finally {
      alertDialog.remove();
    }
  });

  it('yields Escape to the open Workbench app launcher ([data-wb-apps-open="true"])', () => {
    render(<Harness />);
    const launcher = document.createElement('div');
    launcher.setAttribute('data-wb-apps-open', 'true');
    document.body.appendChild(launcher);
    try {
      fireEvent.keyDown(window, { key: 'Escape', bubbles: true });
      expect(screen.getByTestId('modal-open-flag')).toHaveTextContent('true');
    } finally {
      launcher.remove();
    }
  });

  it('yields Escape to a higher-layered modal dialog stacked above McpToolEditorModal', () => {
    render(<Harness />);
    const topModal = document.createElement('div');
    topModal.setAttribute('role', 'dialog');
    topModal.setAttribute('aria-modal', 'true');
    topModal.style.zIndex = '9999';
    document.body.appendChild(topModal);
    try {
      fireEvent.keyDown(window, { key: 'Escape', bubbles: true });
      expect(screen.getByTestId('modal-open-flag')).toHaveTextContent('true');
    } finally {
      topModal.remove();
    }
  });
});
