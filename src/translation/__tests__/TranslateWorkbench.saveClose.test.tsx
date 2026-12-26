import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TranslateWorkbench } from '@/components/TranslateWorkbench';
import type { TranslationSession } from '@/dstu/adapters/translationDstuAdapter';
import { confirmTabClose, isTabDirty } from '@/features/learning-hub/closeTabGate';
import { createTab } from '@/features/learning-hub/types/tabs';

vi.mock('@/features/workbench/apps/content/ContentCloseConfirmation', () => ({
  requestContentCloseDecision: async () => 'save',
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/tauriApi', () => ({ TauriAPI: { getSetting: async () => null } }));
vi.mock('@/utils/settingsApi', () => ({ getSetting: async () => null, saveSetting: async () => {} }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => vi.fn() }));
vi.mock('react-i18next', async original => {
  const t = (key: string) => key;
  return { ...(await original<typeof import('react-i18next')>()), useTranslation: () => ({ t, i18n: { language: 'en-US' } }) };
});

const original: TranslationSession = {
  id: 'tr_save_close', sourceText: 'Hello', translatedText: '你好', srcLang: 'auto', tgtLang: 'zh-CN',
  createdAt: 1, updatedAt: 2,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

it.each(['sourceText', 'translatedText'] as const)('keeps edits to %s made during Save and Close', async field => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<void>();
  const save = vi.fn<(session: TranslationSession) => Promise<void>>()
    .mockResolvedValue(undefined).mockReturnValueOnce(pending.promise);
  const tab = createTab({ type: 'translation', resourceId: original.id, dstuPath: `/${original.id}`, title: 'Exercise' });
  const page = (session: TranslationSession) =>
    <TranslateWorkbench dstuMode={{ session, resourceId: tab.resourceId, onSessionSave: save }} />;
  const view = render(page(original));
  let editor = screen.getByDisplayValue(original.sourceText);
  if (field === 'translatedText') {
    const name = 'translation:target_section.edit';
    fireEvent.click(screen.getByRole('button', { name }));
    editor = screen.getByRole('textbox', { name });
  }

  fireEvent.change(editor, { target: { value: 'First draft' } });
  let closing!: Promise<boolean>;
  await act(async () => { closing = confirmTabClose(tab); });
  expect(save).toHaveBeenCalledTimes(1);
  const first = save.mock.calls[0][0];
  expect(first[field]).toBe('First draft');
  fireEvent.change(editor, { target: { value: 'Second draft' } });
  await act(async () => { pending.resolve(); });
  view.rerender(page(first));
  expect(await closing).toBe(false);
  expect(editor).toBeInTheDocument();
  expect(editor).toHaveValue('Second draft');
  expect(isTabDirty(tab)).toBe(true);

  // Source edits autosave. Target edits are included on the next explicit save.
  if (field === 'sourceText') {
    await act(async () => { await vi.advanceTimersByTimeAsync(160); });
    expect(isTabDirty(tab)).toBe(false);
  }
  expect(await confirmTabClose(tab)).toBe(true);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ id: original.id, [field]: 'Second draft' }));
  expect(isTabDirty(tab)).toBe(false);
  view.unmount();
  await vi.advanceTimersByTimeAsync(300);
  expect(save).toHaveBeenCalledTimes(2);
});
