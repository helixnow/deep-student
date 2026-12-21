import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/utils/settingsApi', () => ({
  getSetting: vi.fn().mockResolvedValue(null),
  saveSetting: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

import { PromptPanel } from '../PromptPanel';

describe('PromptPanel instant-apply settings layout', () => {
  it('omits manual save footer and applies changes immediately on mobile and desktop', () => {
    const setFormality = vi.fn();
    const onRestoreDefaultPrompt = vi.fn();

    render(
      <PromptPanel
        customPrompt="custom"
        setCustomPrompt={vi.fn()}
        onRestoreDefaultPrompt={onRestoreDefaultPrompt}
        isOpen={true}
        setIsOpen={vi.fn()}
        formality="auto"
        setFormality={setFormality}
        mobileFullscreen={true}
      />,
    );

    expect(screen.queryByTestId('translation-settings-sticky-footer')).toBeNull();
    expect(screen.queryByRole('button', { name: 'translation:prompt_editor.save' })).toBeNull();
    expect(screen.getByTestId('translation-settings-autosave-hint')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'translation:prompt_editor.restore_default' }));
    expect(onRestoreDefaultPrompt).toHaveBeenCalledTimes(1);
  });
});

it('commits deletion before leaving settings and gives inline glossary fields names', () => {
  const setGlossary = vi.fn();
  const { unmount } = render(
    <PromptPanel
      customPrompt="" setCustomPrompt={vi.fn()} onRestoreDefaultPrompt={vi.fn()}
      isOpen setIsOpen={vi.fn()} formality="auto" setFormality={vi.fn()}
      glossary={[['Recall', '查全率'], ['Precision', '查准率']]} setGlossary={setGlossary}
    />,
  );
  fireEvent.click(screen.getAllByRole('button', { name: 'translation:prompt_panel.glossary.edit' })[0]!);
  const edit = screen.getByDisplayValue('查全率');
  expect.soft(edit).toHaveAccessibleName('translation:prompt_editor.glossary_target');
  fireEvent.keyDown(edit, { key: 'Enter', isComposing: true });
  expect(setGlossary).not.toHaveBeenCalled();
  fireEvent.keyDown(edit, { key: 'Escape' });
  fireEvent.click(screen.getAllByRole('button', { name: 'translation:prompt_panel.glossary.remove' })[0]!);
  unmount();
  expect(setGlossary).toHaveBeenCalledWith([['Precision', '查准率']]);
});
