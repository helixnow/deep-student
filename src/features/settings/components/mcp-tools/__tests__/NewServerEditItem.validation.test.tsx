import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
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

describe('NewServerEditItem inline validation', () => {
  it('shows inline error messages instead of silently returning on empty name or invalid URL', () => {
    const onSave = vi.fn();
    render(<NewServerEditItem onSave={onSave} onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings:mcp_server_edit.create' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('new-server-error-name')).toHaveTextContent('settings:validations.enter_tool_name');
    expect(screen.getByTestId('new-server-error-url')).toHaveTextContent('settings:validations.invalid_http_url');
  });

  it('validates invalid URL when name is provided', () => {
    const onSave = vi.fn();
    render(<NewServerEditItem onSave={onSave} onCancel={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText('settings:mcp_server_edit.server_name_placeholder'), {
      target: { value: 'My SSE Server' },
    });
    fireEvent.change(screen.getByPlaceholderText('https://api.example.com/mcp'), {
      target: { value: 'invalid-url' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings:mcp_server_edit.create' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByTestId('new-server-error-name')).not.toBeInTheDocument();
    expect(screen.getByTestId('new-server-error-url')).toHaveTextContent('settings:validations.invalid_http_url');
  });
});
