import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import common from '@/locales/en-US/common.json';
import settings from '@/locales/en-US/settings.json';
import type { ModelProfile, VendorConfig } from '@/types';
import { BulkModelEditDialog } from '../BulkModelEditDialog';
import { allowedBulkProtocols, applyModelBatchPatch, parseBulkParameters } from '../bulkModelEdit';

vi.mock('react-i18next', () => ({
  useTranslation: (namespace: string | string[]) => ({ i18n, t: i18n.getFixedT(null, namespace) }),
}));

const vendor: VendorConfig = {
  id: 'test', name: 'Test', providerType: 'custom', baseUrl: 'https://example.invalid/v1', apiKey: '',
};
const profile: ModelProfile = {
  id: 'a', vendorId: vendor.id, model: 'model-a', label: 'A', modelAdapter: 'general',
  enabled: true, isMultimodal: false, isEmbedding: false, isReranker: false,
  isReasoning: false, maxOutputTokens: 131072, temperature: 0.25, contextWindow: 512,
};
const reasoning: ModelProfile = {
  ...profile, id: 'b', temperature: 0, isReasoning: true, supportsReasoning: true,
  reasoningEffort: 'high', thinkingEnabled: true, enableThinking: true, includeThoughts: true,
  thinkingBudget: 2048, reasoningSplit: true, supportsTools: true, extraBody: { custom: 1 },
};
const profiles = [profile, reasoning, { ...profile, id: 'c', isReadOnly: true }, { ...profile, id: 'd', isBuiltin: true }];
const i18n = i18next.createInstance();
const copy = settings.bulk_model_edit;
beforeAll(async () => {
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { common, settings } }, fallbackLng: false });
});
afterEach(cleanup);

describe('bulk model changes', () => {
  it('preserves untouched provider values, explicit limits and custom fields', () => {
    expect(applyModelBatchPatch(reasoning, { temperature: 0 })).toBe(reasoning);
    expect(applyModelBatchPatch(profile, { isReasoning: false, isImageGeneration: false })).toBe(profile);
    const { patch, invalid } = parseBulkParameters({ temperature: '0', maxOutputTokens: ' ', contextWindow: '' });
    expect(invalid).toEqual([]);
    expect(patch).toEqual({ temperature: 0 });
    expect(applyModelBatchPatch(profile, patch)).toEqual({ ...profile, temperature: 0 });
    expect(applyModelBatchPatch(reasoning, { maxTokensLimit: 4096 })).toEqual({ ...reasoning, maxTokensLimit: 4096 });
    for (const protectedModel of profiles.slice(2)) {
      expect(applyModelBatchPatch(protectedModel, patch)).toBe(protectedModel);
    }
  });

  it('synchronizes dependent capability fields in both directions', () => {
    const image = applyModelBatchPatch({ ...reasoning, isEmbedding: true, isReranker: true }, { isImageGeneration: true });
    expect(image).toMatchObject({
      isImageGeneration: true, supportsTools: false, isEmbedding: false, isReranker: false,
      isReasoning: false, supportsReasoning: false, enableThinking: false, thinkingEnabled: false,
      includeThoughts: false, thinkingBudget: undefined, reasoningEffort: undefined, reasoningSplit: false,
    });
    expect(applyModelBatchPatch(image, { isReasoning: true })).toMatchObject({
      isImageGeneration: false, isReasoning: true, supportsReasoning: true,
    });
    for (const key of ['isEmbedding', 'isReranker', 'supportsTools']) {
      expect(applyModelBatchPatch(image, { [key]: true })).toMatchObject({ [key]: true, isImageGeneration: false });
    }
    expect(applyModelBatchPatch(reasoning, { isReasoning: false })).toMatchObject({
      supportsReasoning: false, thinkingBudget: undefined, thinkingEnabled: false, supportsTools: true,
    });
  });

  it.each(['gpt-image-1', 'provider/DALL-E-3', 'Imagen-4', 'host:FLUX.1'])(
    'keeps inferred image generation intact for %s even without the stored flag',
    model => {
      const image = { ...profile, model };
      for (const patch of [
        { isImageGeneration: false }, { isReasoning: true }, { supportsTools: true },
        { isEmbedding: true }, { isReranker: true },
      ]) {
        expect(applyModelBatchPatch(image, { ...patch, temperature: 0 })).toBe(image);
      }
      expect(applyModelBatchPatch(image, { temperature: 0 })).toEqual({ ...image, temperature: 0 });
      expect(applyModelBatchPatch({ ...profile, label: model }, { isReasoning: true }).isReasoning).toBe(true);
    },
  );

  it('only offers protocols available to the entire selection and supports restoring inheritance', () => {
    const provider = { ...vendor, providerType: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' };
    const current = { ...profile, model: 'deepseek-v4-pro', apiProtocol: 'openai_responses' as const };
    const legacy = { ...profile, model: 'deepseek-v3.2' };
    expect(allowedBulkProtocols(provider, [current], 'deepseek')).toContain('openai_responses');
    expect(allowedBulkProtocols(provider, [current, legacy], 'deepseek')).not.toContain('openai_responses');
    expect(allowedBulkProtocols({ ...vendor, baseUrl: 'https://api.anthropic.com' }, profiles)).toEqual(['anthropic_messages']);
    expect(applyModelBatchPatch(current, { apiProtocol: undefined }).apiProtocol).toBeUndefined();
    expect(applyModelBatchPatch(current, {}).apiProtocol).toBe('openai_responses');
  });

  it('accepts inclusive limits and rejects malformed, fractional or out of range token counts', () => {
    expect(parseBulkParameters({ temperature: '.5', maxOutputTokens: '1', maxTokensLimit: '1000000', contextWindow: '1024' }))
      .toEqual({ patch: { temperature: 0.5, maxOutputTokens: 1, maxTokensLimit: 1000000, contextWindow: 1024 }, invalid: [] });
    for (const values of [
      { temperature: '-1', maxOutputTokens: '0', maxTokensLimit: '1.5', contextWindow: '1023' },
      { temperature: '2.1', maxOutputTokens: '128001', maxTokensLimit: '1000001', contextWindow: '2000001' },
      { temperature: 'NaN', maxOutputTokens: '1e4', maxTokensLimit: '0x40', contextWindow: 'Infinity' },
    ]) {
      expect(parseBulkParameters(values)).toEqual({ patch: {}, invalid: Object.keys(values) });
    }
  });
});

function show(onApply = vi.fn(async () => true)) {
  const onOpenChange = vi.fn();
  const dialog = (selected = profiles) => (
    <BulkModelEditDialog open vendor={vendor} profiles={selected} onApply={onApply} onOpenChange={onOpenChange} />
  );
  const view = render(dialog());
  return { ...view, onOpenChange, onApply, dialog };
}
const radio = (group: string, name: string) =>
  within(screen.getByRole('radiogroup', { name: group })).getByRole('radio', { name });
const apply = () => screen.getByRole('button', { name: /^Apply/ });

describe('bulk property dialog', () => {
  it('derives the count from actual edits and never submits partial invalid input', async () => {
    const { onApply, onOpenChange } = show();
    expect(apply()).toBeDisabled();
    expect(screen.getAllByRole('radio', { checked: true })).toHaveLength(6);
    fireEvent.change(screen.getByLabelText(copy.parameter.temperature), { target: { value: '0' } });
    expect(apply()).toHaveTextContent('Apply (1)');
    const limit = screen.getByLabelText(copy.parameter.maxTokensLimit);
    fireEvent.change(limit, { target: { value: '1.5' } });
    expect(limit).toHaveAccessibleDescription(/whole number/);
    expect(apply()).toBeDisabled();
    fireEvent.submit(limit.closest('form')!);
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.change(limit, { target: { value: '' } });
    fireEvent.click(apply());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onApply).toHaveBeenCalledWith({ temperature: 0 });
  });

  it('previews linked changes, supports keyboard reversal and retains the draft after failed saves', async () => {
    const { onApply, onOpenChange } = show(vi.fn(async () => false));
    const user = userEvent.setup();
    await user.click(radio(copy.capability.isImageGeneration, copy.on));
    expect(radio(copy.capability.isReasoning, copy.off)).toBeChecked();
    expect(radio(copy.capability.supportsTools, copy.off)).toBeChecked();
    await user.click(radio(copy.capability.isReasoning, copy.on));
    expect(radio(copy.capability.isImageGeneration, copy.off)).toBeChecked();
    await user.keyboard('{Home}');
    expect(apply()).toBeDisabled();
    await user.click(radio(copy.capability.isReasoning, copy.off));
    await user.click(apply());
    expect(onApply).toHaveBeenCalledWith({ isReasoning: false });
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.failed);
    expect(radio(copy.capability.isReasoning, copy.off)).toBeChecked();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('blocks the entire mixed batch until inferred image capability conflicts are cleared', async () => {
    const { onApply, rerender, dialog } = show();
    const image = { ...profile, model: 'gpt-image-1', id: 'image', isImageGeneration: true };
    const locked = { ...image, id: 'locked', isReadOnly: true };
    rerender(dialog([profile, image, locked]));
    const temperature = screen.getByLabelText(copy.parameter.temperature);
    fireEvent.change(temperature, { target: { value: '0' } });
    fireEvent.click(radio(copy.capability.isReasoning, copy.on));
    expect(screen.getByRole('alert')).toHaveTextContent('gpt-image-1');
    expect(screen.getByRole('alert')).toHaveTextContent('1 affected');
    expect(apply()).toBeDisabled();
    fireEvent.submit(temperature.closest('form')!);
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(radio(copy.capability.isReasoning, copy.keep));
    fireEvent.click(radio(copy.capability.isImageGeneration, copy.off));
    expect(apply()).toBeDisabled();
    fireEvent.click(radio(copy.capability.isImageGeneration, copy.keep));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(apply()).toHaveTextContent('Apply (2)');
    fireEvent.click(apply());
    await waitFor(() => expect(onApply).toHaveBeenCalledWith({ temperature: 0 }));
  });

  it('ignores duplicate submissions and late completion after the selection changes', async () => {
    let finish!: (result: boolean) => void;
    const { onApply, onOpenChange, rerender, dialog } = show(vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; })));
    fireEvent.click(radio(copy.capability.isEmbedding, copy.on));
    fireEvent.click(apply());
    fireEvent.submit(screen.getByLabelText(copy.parameter.temperature).closest('form')!);
    expect(onApply).toHaveBeenCalledOnce();
    rerender(dialog([profile]));
    await act(async () => finish(true));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(apply()).toBeDisabled();
  });
});
