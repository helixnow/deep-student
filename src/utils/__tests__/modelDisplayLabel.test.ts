import { describe, expect, it } from 'vitest';
import { resolveDistinctModelDisplayLabel } from '../modelDisplayLabel';

describe('resolveDistinctModelDisplayLabel', () => {
  it('keeps the concise model slug when a vendor has only one profile for that model', () => {
    const models = [
      { id: 'cfg-1', vendorId: 'v-1', vendorName: 'DeepSeek', model: 'deepseek-chat', name: 'DeepSeek - deepseek-chat' },
      { id: 'cfg-2', vendorId: 'v-1', vendorName: 'DeepSeek', model: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ];
    expect(resolveDistinctModelDisplayLabel(models[0], models)).toBe('deepseek-chat');
    expect(resolveDistinctModelDisplayLabel(models[1], models)).toBe('deepseek-reasoner');
  });

  it('uses custom profile label when same vendor has multiple profiles for the same model', () => {
    const models = [
      { id: 'cfg-1', vendorId: 'v-1', vendorName: 'DeepSeek', model: 'deepseek-chat', name: 'deepseek-chat' },
      { id: 'cfg-2', vendorId: 'v-1', vendorName: 'DeepSeek', model: 'deepseek-chat', name: 'DeepSeek High', reasoningEffort: 'high' },
    ];
    expect(resolveDistinctModelDisplayLabel(models[0], models)).toBe('deepseek-chat');
    expect(resolveDistinctModelDisplayLabel(models[1], models)).toBe('DeepSeek High');
  });

  it('disambiguates same-model siblings sharing the same label via reasoningEffort', () => {
    const models = [
      { id: 'cfg-1', vendorId: 'v-1', model: 'o3-mini', name: 'o3-mini', reasoningEffort: 'low' },
      { id: 'cfg-2', vendorId: 'v-1', model: 'o3-mini', name: 'o3-mini', reasoningEffort: 'high' },
    ];
    expect(resolveDistinctModelDisplayLabel(models[0], models)).toBe('o3-mini (low)');
    expect(resolveDistinctModelDisplayLabel(models[1], models)).toBe('o3-mini (high)');
  });
});
