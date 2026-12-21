import { beforeAll, describe, expect, it, vi } from 'vitest';
import { builtinPresets, registerBuiltinPresets } from '../../presets';
import { PresetRegistry } from '../../registry';
import * as excerptIngest from '../../utils/excerptIngest';
import { createMindMapStore } from '../mindmapStore';

describe('structure preset themes', () => {
  beforeAll(registerBuiltinPresets);

  it.each(builtinPresets)('keeps the selected theme when switching to $id', (preset) => {
    const store = createMindMapStore();
    store.getState().setStyleId('dark');
    store.getState().applyPreset(preset.id);

    const state = store.getState();
    expect(state.styleId).toBe('dark');
    expect(state.document.meta?.renderConfig).toMatchObject({
      layoutId: preset.layoutId,
      direction: preset.layoutDirection,
      edgeType: preset.edgeType,
      styleId: 'dark',
    });
    state.applyPreset(preset.id);
    expect(store.getState()._documentVersion).toBe(state._documentVersion);
  });

  it('only resyncs anchor colors when a preset explicitly changes the theme', () => {
    const store = createMindMapStore();
    store.getState().setStyleId('dark');
    const id = 'test-reset-theme';
    const sync = vi.spyOn(excerptIngest, 'syncMindMapAnchorEdges');
    PresetRegistry.register({
      id,
      name: 'Default theme',
      category: 'custom',
      layoutId: 'orgchart-vertical',
      layoutDirection: 'down',
      edgeType: 'smoothstep',
      styleId: 'default',
    });
    try {
      store.getState().applyPreset('orgchart-vertical-down');
      expect(sync).not.toHaveBeenCalled();
      store.getState().applyPreset(id);
      expect(store.getState().styleId).toBe('default');
      expect(store.getState().document.meta?.renderConfig?.styleId).toBe('default');
      expect(sync).toHaveBeenCalledOnce();
    } finally {
      sync.mockRestore();
      PresetRegistry.unregister(id);
    }
  });
});
