import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ApiConfig } from '@/types';
import { ShadApiEditModal } from '../ShadApiEditModal';
import { convertApiConfigToProfile, convertProfileToApiConfig } from '../modelConverters';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const translation = { t: (key: string) => key };
  return { ...actual, useTranslation: () => translation };
});

const vendor = {
  id: 'test-provider', name: 'Test', providerType: 'custom', baseUrl: 'https://example.invalid', apiKey: '',
};
const api: ApiConfig = {
  id: 'test-profile', name: 'Draft', vendorId: vendor.id, model: 'test-chat', modelAdapter: 'deepseek',
  apiKey: '', baseUrl: vendor.baseUrl, enabled: true, isMultimodal: false, isReasoning: false,
  isEmbedding: false, isReranker: false, temperature: 0.7, maxOutputTokens: 8192,
};

function editor(override: Partial<ApiConfig> = {}) {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const view = render(
    <ShadApiEditModal api={{ ...api, ...override }} onSave={onSave} onCancel={onCancel} embeddedMode hideConnectionFields />
  );
  return { ...view, onSave, onCancel };
}

const advanced = () => fireEvent.click(screen.getByRole('tab', { name: 'settings:api.modal.advanced_settings' }));
const save = () => fireEvent.click(screen.getByRole('button', { name: 'common:actions.save' }));
const field = (key: string) => screen.getByRole('spinbutton', { name: 'settings:api.modal.fields.' + key });

describe('profile parameters during editing', () => {
  it('keeps explicit values when changing only the display name, including values equal to the generic defaults', () => {
    const { onSave, unmount } = editor();
    fireEvent.change(screen.getByDisplayValue('Draft'), { target: { value: 'Renamed' } });
    save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Renamed', temperature: 0.7, maxOutputTokens: 8192,
    }));
    const stored = convertApiConfigToProfile(onSave.mock.calls[0][0], vendor.id);
    unmount();
    editor(convertProfileToApiConfig(stored, vendor));
    advanced();
    expect(field('temperature')).toHaveValue(0.7);
    expect(field('max_tokens')).toHaveValue(8192);
  });

  it('permits provider values and custom decimal parameters under native form validation', async () => {
    const { onSave } = editor({
      modelAdapter: 'general', temperature: 0.13, maxOutputTokens: 131072, contextWindow: 1000000, minP: 0.015,
    });
    const user = userEvent.setup();
    const first = screen.getByRole('tab', { name: 'settings:api.modal.basic_info' });
    first.focus();
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(screen.getByRole('tab', { selected: true })).toHaveFocus();
    for (const input of screen.getAllByRole('spinbutton')) {
      expect(input).toBeValid();
      expect(input).toHaveAccessibleName();
    }
    fireEvent.change(field('max_tokens_limit'), { target: { value: '8500' } });
    await user.click(screen.getByRole('button', { name: 'common:actions.save' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      temperature: 0.13, maxOutputTokens: 131072, contextWindow: 1000000, maxTokensLimit: 8500, minP: 0.015,
    }));
  });

  it('keeps the legacy automatic output limit through a name-only save', () => {
    const { onSave } = editor({ maxOutputTokens: 0 });
    save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 0 }));
  });

  it('still offers adapter defaults for a blank draft and keeps cancel separate from save', () => {
    const { onSave, onCancel } = editor({ model: '' });
    advanced();
    expect(field('temperature')).toHaveValue(0.6);
    expect(field('max_tokens')).toHaveValue(32768);
    fireEvent.change(field('temperature'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
  });
});
