import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  MobileSubviewChromeProvider,
  useMobileSubviewChromeHost,
} from '@/components/layout/MobileSubviewChromeContext';
import {
  MobileHeaderActiveViewSync,
  MobileHeaderProvider,
  useMobileHeader,
} from '@/components/layout/MobileHeaderContext';
import { UnifiedMobileHeader } from '@/components/layout/UnifiedMobileHeader';

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: true, isMobile: true, breakpoint: 'xs' }),
  usePhoneLandscape: () => false,
}));

vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../SourcePanel', () => ({
  SourcePanel: () => <div data-testid="mock-source-panel" />,
}));

vi.mock('../TargetPanel', () => ({
  TargetPanel: () => <div data-testid="mock-target-panel" />,
}));

vi.mock('../PromptPanel', () => ({
  PromptPanel: () => <div data-testid="mock-prompt-panel" />,
}));

import { TranslationMain } from '../TranslationMain';

function MobileShellHarness({ children, title = '论文摘要翻译' }: { children: React.ReactNode; title?: string }) {
  const { activeSubviewChrome, subviewChromeHost } = useMobileSubviewChromeHost();
  useMobileHeader(
    'learning-hub',
    {
      title: activeSubviewChrome?.title ?? title,
      showBackArrow: true,
      onMenuClick: activeSubviewChrome?.onBack ?? (() => {}),
      rightActions: activeSubviewChrome?.rightActions,
    },
    [activeSubviewChrome, title],
    true,
  );
  return (
    <MobileSubviewChromeProvider value={subviewChromeHost}>
      <UnifiedMobileHeader progressiveBlur={false} />
      {children}
    </MobileSubviewChromeProvider>
  );
}

function renderTranslationMain(
  overrides: Partial<React.ComponentProps<typeof TranslationMain>> = {},
  withMobileHeaderHost = false,
) {
  const setFormality = vi.fn();
  const setShowPromptEditor = vi.fn();
  const element = (
    <TranslationMain
      srcLang="en"
      setSrcLang={vi.fn()}
      tgtLang="zh-CN"
      setTgtLang={vi.fn()}
      sourceText="Hello world"
      setSourceText={vi.fn()}
      translatedText="你好，世界"
      isTranslating={false}
      customPrompt=""
      setCustomPrompt={vi.fn()}
      showPromptEditor={false}
      setShowPromptEditor={setShowPromptEditor}
      formality="auto"
      setFormality={setFormality}
      domain="general"
      setDomain={vi.fn()}
      glossary={[]}
      setGlossary={vi.fn()}
      isEditingTranslation={false}
      editedTranslation=""
      setEditedTranslation={vi.fn()}
      translationQuality={null}
      isSpeaking={false}
      isAutoTranslate={false}
      setIsAutoTranslate={vi.fn()}
      isSyncScroll={false}
      setIsSyncScroll={vi.fn()}
      onSwapLanguages={vi.fn()}
      onFilesDropped={vi.fn()}
      onSavePrompt={vi.fn()}
      onRestoreDefaultPrompt={vi.fn()}
      onTranslate={vi.fn()}
      onCancelTranslation={vi.fn()}
      onClear={vi.fn()}
      onEditTranslation={vi.fn()}
      onSaveEditedTranslation={vi.fn()}
      onCancelEdit={vi.fn()}
      onSpeak={vi.fn()}
      onCopyResult={vi.fn()}
      onExportTranslation={vi.fn()}
      onRateTranslation={vi.fn()}
      {...overrides}
    />
  );

  const withHost = (child: React.ReactNode, title?: string) => (
    <MobileHeaderProvider>
      <MobileHeaderActiveViewSync activeView="learning-hub" />
      <MobileShellHarness title={title}>{child}</MobileShellHarness>
    </MobileHeaderProvider>
  );
  const view = render(withMobileHeaderHost ? withHost(element) : element);
  return { view, setFormality, setShowPromptEditor, element, withHost };
}

describe('TranslationMain mobile chrome & language select sizing', () => {
  it('publishes the current document title when replacing the exam header, including after settings', () => {
    const { view, element, withHost } = renderTranslationMain({ documentTitle: '研讨课译文' }, true);
    view.rerender(withHost(null, '统计题目集'));
    expect(screen.getByText('统计题目集')).toBeVisible();
    view.rerender(withHost(element, '研讨课译文'));
    expect(screen.getByText('研讨课译文')).toBeVisible();
    view.rerender(withHost(React.cloneElement(element, { showPromptEditor: true }), '研讨课译文'));
    expect(screen.getByText('translation:prompt_editor.title')).toBeVisible();
    view.rerender(withHost(React.cloneElement(element, { documentTitle: '研讨课修订稿' }), '研讨课修订稿'));
    expect(screen.getByText('研讨课修订稿')).toBeVisible();
    expect(screen.queryByText('统计题目集')).not.toBeInTheDocument();
  });

  it('renders the formality SegmentedControl in the toolbar and preserves min-w-[6.75rem] on target LanguageSelect', () => {
    const { setFormality } = renderTranslationMain();

    const formalityBar = screen.getByTestId('translation-formality-bar');
    expect(formalityBar).toBeInTheDocument();
    expect(formalityBar.className).not.toMatch(/(?:^|\s)hidden(?:\s|$)/);
    expect(formalityBar.className).toContain('min-w-0');
    expect(formalityBar.className).toContain('max-w-full');

    const targetSelect = screen.getByTestId('translation-target-lang-select');
    expect(targetSelect.className).toContain('min-w-[6.75rem]');
    expect(targetSelect.className).toContain('shrink-0');

    const group = within(formalityBar).getByRole('radiogroup', {
      name: 'translation:prompt_editor.formality',
    });
    const radios = within(group).getAllByRole('radio');
    expect(radios).toHaveLength(3);

    const formalOption = within(group).getByRole('radio', {
      name: 'translation:prompt_editor.formality_formal',
    });
    fireEvent.click(formalOption);
    expect(setFormality).toHaveBeenCalledWith('formal');
  });

  it('opens visible, clickable menu items when tapping UnifiedMobileHeader More button on < 768px', async () => {
    const { setShowPromptEditor, setFormality } = renderTranslationMain({}, true);

    const moreTrigger = screen.getByTestId('translation-mobile-header-more');
    fireEvent.click(moreTrigger);

    const settingsItem = await screen.findByTestId('translation-mobile-menu-settings');
    expect(settingsItem).toBeVisible();

    const menuItems = screen.getAllByRole('menuitem');
    expect(menuItems.length).toBeGreaterThanOrEqual(5);

    fireEvent.click(settingsItem);
    expect(setShowPromptEditor).toHaveBeenCalledWith(true);

    fireEvent.click(moreTrigger);
    const formalItem = await screen.findByRole('menuitem', {
      name: /translation:prompt_editor\.formality_formal|正式/,
    });
    fireEvent.click(formalItem);
    expect(setFormality).toHaveBeenCalledWith('formal');
  });
});

it('leaves Enter to the IME while searching for a target language', async () => {
  const setTgtLang = vi.fn();
  renderTranslationMain({ setTgtLang });
  fireEvent.click(screen.getByTestId('translation-target-lang-select'));
  const search = await screen.findByPlaceholderText('translation:language_select.search_placeholder');
  fireEvent.change(search, { target: { value: 'japanese' } });
  fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 });
  expect(setTgtLang).not.toHaveBeenCalled();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(setTgtLang).toHaveBeenCalledWith('ja');
});
