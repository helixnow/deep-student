import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { NewServerEditItem } from '../NewServerEditItem';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/components/shared/UnifiedCodeEditor', () => ({
  UnifiedCodeEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const SettingsWindowEscapeStub: React.FC<{ onWindowClose: () => void; children: React.ReactNode }> = ({
  onWindowClose,
  children,
}) => {
  useEventRegistry(
    [
      {
        target: 'document',
        type: 'keydown',
        options: { capture: true },
        listener: (event) => {
          const e = event as KeyboardEvent;
          if (e.key === 'Escape' && !e.defaultPrevented) {
            onWindowClose();
          }
        },
      },
    ],
    [onWindowClose],
  );
  return (
    <div data-wb-window data-focused="">
      {children}
    </div>
  );
};

describe('NewServerEditItem Escape key handling', () => {
  afterEach(() => {
    cleanup();
  });

  it('consumes Escape in capture phase to cancel inline form before SettingsAppWindow document listener closes Settings', () => {
    const onCancel = vi.fn();
    const settingsWindowCloseSpy = vi.fn();

    render(
      <SettingsWindowEscapeStub onWindowClose={settingsWindowCloseSpy}>
        <NewServerEditItem onSave={vi.fn()} onCancel={onCancel} />
      </SettingsWindowEscapeStub>,
    );

    const nameInput = screen.getByPlaceholderText('settings:mcp_server_edit.server_name_placeholder');
    nameInput.focus();
    fireEvent.keyDown(nameInput, { key: 'Escape', bubbles: true });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(settingsWindowCloseSpy).not.toHaveBeenCalled();
  });

  it('ignores Escape during IME composition or when an inner overlay menu is open', () => {
    const onCancel = vi.fn();
    render(
      <div>
        <NewServerEditItem onSave={vi.fn()} onCancel={onCancel} />
      </div>,
    );

    const nameInput = screen.getByPlaceholderText('settings:mcp_server_edit.server_name_placeholder');
    fireEvent.keyDown(nameInput, { key: 'Escape', isComposing: true, bubbles: true });
    expect(onCancel).not.toHaveBeenCalled();

    const popper = document.createElement('div');
    popper.setAttribute('data-radix-popper-content-wrapper', '');
    document.body.appendChild(popper);
    try {
      fireEvent.keyDown(nameInput, { key: 'Escape', bubbles: true });
      expect(onCancel).not.toHaveBeenCalled();
    } finally {
      popper.remove();
    }
  });
});
