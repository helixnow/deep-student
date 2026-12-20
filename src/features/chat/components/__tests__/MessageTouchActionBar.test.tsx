import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import en from '@/locales/en-US/chatV2.json';
import { MessageTouchActionBar } from '../message/MessageTouchActionBar';

// The shared test translation shim only serves Chinese strings.
const i18n = createInstance();
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: i18n.getFixedT('en-US', 'chatV2') }),
}));

async function openActions() {
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { chatV2: en } } });
  const actions = {
    onClose: vi.fn(),
    onCopy: vi.fn(async () => {}),
    onRetry: vi.fn(async () => {}),
    onSaveAsNote: vi.fn(async () => {}),
    onDelete: vi.fn(async () => {}),
  };
  render(<MessageTouchActionBar {...actions} open isUser={false} isLocked={false} canEdit={false} canDelete />);
  return actions;
}

describe('MessageTouchActionBar', () => {
  it('keeps localized action names when the toolbar collapses to icons', async () => {
    const actions = await openActions();
    const save = screen.getByRole('button', { name: 'Save as Note' });
    expect(save).toHaveTextContent('Save as Note');
    expect(save).toHaveAttribute('title', 'Save as Note');
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    await waitFor(() => expect(actions.onClose).toHaveBeenCalledOnce());
    expect(actions.onRetry).toHaveBeenCalledOnce();
    expect(actions.onDelete).not.toHaveBeenCalled();
  });

  it('dedicates the row to confirmation and keeps the first cancel non-destructive', async () => {
    const actions = await openActions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('button', { name: 'Confirm Delete' })).toHaveTextContent('Confirm Delete');
    expect(screen.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeInTheDocument();
    expect(actions.onClose).not.toHaveBeenCalled();
    expect(actions.onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }));
    await waitFor(() => expect(actions.onDelete).toHaveBeenCalledOnce());
  });
});
