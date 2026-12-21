import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const templates: Record<string, { id: string; name: string }> = {
  'design-lab': { id: 'design-lab', name: 'Lab' },
  'design-marginalia': { id: 'design-marginalia', name: 'Marginalia' },
};
let resolveSecond: (() => void) | null = null;

const { templateManager } = vi.hoisted(() => ({
  templateManager: {
    isInitialLoadPending: false,
    subscribe: vi.fn((_refresh: () => void) => () => {}),
  },
}));
vi.mock('@/data/ankiTemplates', () => ({ templateManager }));
vi.mock('@/services/templateService', () => ({
  TemplateService: {
    getInstance: () => ({
      getTemplateById: (id: string) =>
        id === 'design-marginalia'
          ? new Promise((resolve) => { resolveSecond = () => resolve(templates[id]); })
          : Promise.resolve(templates[id] ?? null),
    }),
  },
}));

import { useAnkiTemplateLoader } from '../useAnkiTemplateLoader';

describe('useAnkiTemplateLoader', () => {
  it('waits for the first template inventory before treating an empty cache as a missing template', async () => {
    templateManager.isInitialLoadPending = true;
    const { result } = renderHook(() => useAnkiTemplateLoader('cold'));
    await act(async () => {});
    const duringInitialLoad = result.current.loading;
    templateManager.isInitialLoadPending = false;
    templates.cold = { id: 'cold', name: 'Cold' };
    await act(async () => { templateManager.subscribe.mock.calls.at(-1)![0](); });
    expect(duringInitialLoad).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.template?.id).toBe('cold');
  });

  it('finishes loading a missing template and marks the next lookup busy until it resolves', async () => {
    const { result, rerender } = renderHook((id: string) => useAnkiTemplateLoader(id), {
      initialProps: 'removed-template',
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.template).toBeNull();
    rerender('design-marginalia');
    expect(result.current.loading).toBe(true);
    await act(async () => { resolveSecond?.(); });
    expect(result.current.template?.id).toBe('design-marginalia');
    expect(result.current.loading).toBe(false);
  });

  it('never returns the previous card template while the next one loads', async () => {
    const { result, rerender } = renderHook(({ id }) => useAnkiTemplateLoader(id), {
      initialProps: { id: 'design-lab' as string | null },
    });
    await waitFor(() => expect(result.current.template?.id).toBe('design-lab'));

    rerender({ id: 'design-marginalia' });
    // 切卡首帧起就不能再拿到 design-lab
    expect(result.current.template).toBeNull();
    expect(result.current.loading).toBe(true);

    await act(async () => { resolveSecond?.(); });
    await waitFor(() => expect(result.current.template?.id).toBe('design-marginalia'));
    expect(result.current.loading).toBe(false);
  });
});
