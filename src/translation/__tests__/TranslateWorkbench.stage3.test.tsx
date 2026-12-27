import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TranslationSession } from '@/dstu/adapters/translationDstuAdapter';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  translate: vi.fn(),
  registerContentDirtyChecker: vi.fn(() => () => {}),
  registerContentSaveHandler: vi.fn(() => () => {}),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/translation/useTranslationStream', () => ({
  TRANSLATION_STREAM_UNMOUNTED_ERROR: 'unmounted',
  useTranslationStream: () => {
    const [translatedText, setTranslatedText] = React.useState('');
    return {
      isTranslating: false,
      translatedText,
      translationId: null,
      error: null,
      detectedLang: null,
      isOffline: false,
      translationQuality: null,
      progress: 0,
      tokensPerSecond: null,
      startTime: null,
      partialResultInterrupted: false,
      startTranslation: mocks.translate,
      cancelTranslation: vi.fn(),
      resetState: vi.fn(),
      setTranslatedText,
      acknowledgePartialResult: vi.fn(),
    };
  },
}));
vi.mock('@/features/workbench/apps/content/contentDirtyRegistry', () => ({
  registerContentDirtyChecker: mocks.registerContentDirtyChecker,
  registerContentSaveHandler: mocks.registerContentSaveHandler,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      typeof opts?.defaultValue === 'string' ? opts.defaultValue : key,
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
}));
vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/shared/Resizable', () => ({
  HorizontalResizable: ({ left, right }: { left: React.ReactNode; right: React.ReactNode }) => (
    <div>
      {left}
      {right}
    </div>
  ),
  VerticalResizable: ({ top, bottom }: { top: React.ReactNode; bottom: React.ReactNode }) => (
    <div>
      {top}
      {bottom}
    </div>
  ),
}));
vi.mock('@/translation/TranslationStreamRenderer', () => ({
  TranslationStreamRenderer: ({ content, placeholder }: { content: string; placeholder: string }) => (
    <div data-testid="translation-output">{content || placeholder}</div>
  ),
}));

import TranslateWorkbench from '@/components/TranslateWorkbench';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  detectClearSourceLanguageMismatch,
  isVerbatimUntranslatedOutput,
  readTranslationDraftSnapshot,
  saveTranslationDraftSnapshot,
} from '@/translation/sessionPrefs';

function makeSession(overrides: Partial<TranslationSession> = {}): TranslationSession {
  return {
    id: 'tr-1',
    title: 'Test Translation',
    sourceText: 'Hello world',
    translatedText: '你好，世界',
    srcLang: 'en',
    tgtLang: 'zh-CN',
    formality: 'auto',
    domain: 'general',
    glossary: [],
    createdAt: '2026-11-24T00:00:00Z',
    updatedAt: '2026-11-24T00:00:00Z',
    ...overrides,
  };
}

describe('TranslateWorkbench S3-11 fixes', () => {
  beforeEach(() => {
    cleanup();
    window.localStorage.clear();
    mocks.invoke.mockReset();
    mocks.translate.mockReset();
  });

  it('renders independent Source and Target language selectors and allows direct Target selection', () => {
    const onSessionSave = vi.fn();
    render(
      <TranslateWorkbench
        dstuMode={{
          resourceId: 'tr-1',
          session: makeSession({ srcLang: 'en', tgtLang: 'zh-CN' }),
          onSessionSave,
        }}
      />,
    );

    const srcTrigger = screen.getByTestId('translation-source-lang-select');
    const tgtTrigger = screen.getByTestId('translation-target-lang-select');

    expect(srcTrigger).toHaveAttribute('aria-label', 'translation:languages.source_lang');
    expect(tgtTrigger).toHaveAttribute('aria-label', 'translation:languages.target_lang');

    // Open target selector independently and pick Japanese ('ja') in one click
    fireEvent.click(tgtTrigger);
    const japaneseOption = screen.getByText('translation:languages.ja');
    fireEvent.click(japaneseOption);

    expect(onSessionSave).toHaveBeenCalledWith(
      expect.objectContaining({
        srcLang: 'en',
        tgtLang: 'ja',
      }),
    );
  });

  it('leaves translation and language swap shortcuts to the active input method', () => {
    const onSessionSave = vi.fn();
    render(<TranslateWorkbench dstuMode={{
      resourceId: 'ime',
      session: makeSession({ id: 'ime', sourceText: 'Hello nihao', translatedText: '你好' }),
      onSessionSave,
    }} />);
    const source = screen.getByRole('textbox');
    fireEvent.keyDown(source, { key: 'Enter', ctrlKey: true, isComposing: true });
    fireEvent.keyDown(source, { key: 's', ctrlKey: true, shiftKey: true, keyCode: 229 });
    expect(mocks.translate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('translation-swap-undo-banner')).toBeNull();
    fireEvent.keyDown(source, { key: 's', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('translation-swap-undo-banner')).toBeInTheDocument();
  });

  it('keeps sourceText when swapping languages with empty translatedText and persists updated languages', () => {
    const onSessionSave = vi.fn();
    render(
      <TranslateWorkbench
        dstuMode={{
          resourceId: 'tr-2',
          session: makeSession({
            id: 'tr-2',
            srcLang: 'en',
            tgtLang: 'zh-CN',
            sourceText: 'Untranslated English text',
            translatedText: '',
          }),
          onSessionSave,
        }}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Untranslated English text');

    const swapButton = screen.getByRole('button', { name: 'translation:actions.swap_languages' });
    fireEvent.click(swapButton);

    // Original source text must NOT be erased when translatedText is empty
    expect(textarea.value).toBe('Untranslated English text');
    expect(screen.getByTestId('translation-swap-undo-banner')).toHaveTextContent(
      'translation:workbench_ui.swapped_lang_only_hint',
    );
    expect(onSessionSave).toHaveBeenCalledWith(
      expect.objectContaining({
        srcLang: 'zh-CN',
        tgtLang: 'en',
        sourceText: 'Untranslated English text',
      }),
    );
  });

  it('undoes direction only without overwriting the edited text or its draft', () => {
    const onSessionSave = vi.fn();
    const session = makeSession({
      id: 'tr-lang-edit', srcLang: 'zh-CN', tgtLang: 'en', sourceText: 'A', translatedText: '',
    });
    render(<TranslateWorkbench dstuMode={{ resourceId: session.id, session, onSessionSave }} />);
    fireEvent.click(screen.getByRole('button', { name: 'translation:actions.swap_languages' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'AB' } });
    fireEvent.click(screen.getByTestId('translation-swap-undo-button'));
    expect(screen.getByRole('textbox')).toHaveValue('AB');
    const expected = { srcLang: 'zh-CN', tgtLang: 'en', sourceText: 'AB', translatedText: '' };
    expect(readTranslationDraftSnapshot(session.id)).toMatchObject(expected);
    expect(onSessionSave).toHaveBeenLastCalledWith(expect.objectContaining(expected));
  });

  it('ends direction-only undo on confirmed clear and keeps it off for new text', async () => {
    const session = makeSession({
      id: 'tr-lang-clear', srcLang: 'zh-CN', tgtLang: 'en', sourceText: 'A', translatedText: '',
    });
    render(<TranslateWorkbench dstuMode={{ resourceId: session.id, session, onSessionSave: vi.fn() }} />);
    fireEvent.click(screen.getByRole('button', { name: 'translation:actions.swap_languages' }));
    const clear = () => fireEvent.click(screen.getAllByRole('button', { name: 'translation:actions.clear' })[0]);
    clear();
    expect(screen.getByTestId('translation-swap-undo-button')).toBeInTheDocument();
    await act(async () => { clear(); });
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.queryByTestId('translation-swap-undo-banner')).toBeNull();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'fresh text' } });
    expect(screen.queryByTestId('translation-swap-undo-button')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveValue('fresh text');
  });

  it('withdraws undo when either side of a text swap has changed', () => {
    const session = makeSession({
      id: 'tr-text-edit', srcLang: 'en', tgtLang: 'zh-CN', sourceText: 'A', translatedText: '甲',
    });
    render(<TranslateWorkbench dstuMode={{ resourceId: session.id, session, onSessionSave: vi.fn() }} />);
    fireEvent.click(screen.getByRole('button', { name: 'translation:actions.swap_languages' }));
    expect(screen.getByTestId('translation-swap-undo-button')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '甲乙' } });
    expect(screen.queryByTestId('translation-swap-undo-banner')).toBeNull();
    expect(readTranslationDraftSnapshot(session.id)).toMatchObject({ sourceText: '甲乙', translatedText: 'A' });
  });

  it('offers one-click undo snapshot after swapping non-empty source and translated texts', () => {
    const onSessionSave = vi.fn();
    render(
      <TranslateWorkbench
        dstuMode={{
          resourceId: 'tr-3',
          session: makeSession({
            id: 'tr-3',
            srcLang: 'en',
            tgtLang: 'zh-CN',
            sourceText: 'Original source',
            translatedText: '已翻译文本',
          }),
          onSessionSave,
        }}
      />,
    );

    const swapButton = screen.getByRole('button', { name: 'translation:actions.swap_languages' });
    fireEvent.click(swapButton);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('已翻译文本');

    const banner = screen.getByTestId('translation-swap-undo-banner');
    expect(banner).toHaveTextContent('translation:workbench_ui.swapped_undo_hint');

    fireEvent.click(screen.getByTestId('translation-swap-undo-button'));

    expect(textarea.value).toBe('Original source');
    expect(screen.queryByTestId('translation-swap-undo-banner')).toBeNull();
    expect(onSessionSave).toHaveBeenLastCalledWith(
      expect.objectContaining({
        srcLang: 'en',
        tgtLang: 'zh-CN',
        sourceText: 'Original source',
        translatedText: '已翻译文本',
      }),
    );
  });

  it('restores srcLang and tgtLang when updated session arrives from backend hydration', () => {
    const onSessionSave = vi.fn();
    const { rerender } = render(
      <TranslateWorkbench
        dstuMode={{
          resourceId: 'tr-4',
          session: makeSession({
            id: 'tr-4',
            srcLang: 'en',
            tgtLang: 'zh-CN',
            sourceText: 'Bonjour',
            translatedText: '',
            updatedAt: '2026-11-24T00:00:00Z',
          }),
          onSessionSave,
        }}
      />,
    );

    rerender(
      <TranslateWorkbench
        dstuMode={{
          resourceId: 'tr-4',
          session: makeSession({
            id: 'tr-4',
            srcLang: 'fr',
            tgtLang: 'ja',
            sourceText: 'Bonjour',
            translatedText: 'こんにちは',
            updatedAt: '2026-11-24T00:05:00Z',
          }),
          onSessionSave,
        }}
      />,
    );

    expect(screen.getByTestId('translation-source-lang-select')).toHaveTextContent('translation:languages.fr');
    expect(screen.getByTestId('translation-target-lang-select')).toHaveTextContent('translation:languages.ja');
  });

  it('detects source language mismatch and verbatim output honestly, and triggers real .md Blob download in WebUI (S3-11)', async () => {
    const onSessionSave = vi.fn().mockResolvedValue(undefined);
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const createObjectUrlMock = vi.fn(() => 'blob:mock-md');
    const revokeObjectUrlMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { writable: true, value: createObjectUrlMock });
    Object.defineProperty(URL, 'revokeObjectURL', { writable: true, value: revokeObjectUrlMock });

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const createdDownloads: Array<{ download: string; href: string }> = [];
    const origAppend = document.body.appendChild.bind(document.body);
    const appendSpy = vi.spyOn(document.body, 'appendChild').mockImplementation((node: Node) => {
      if (node instanceof HTMLAnchorElement) {
        createdDownloads.push({ download: node.download, href: node.href });
      }
      return origAppend(node);
    });

    try {
      expect(detectClearSourceLanguageMismatch('今天天气真好，我们去散步吧。', 'en')).toEqual({
        mismatch: true,
        detectedLang: 'zh-CN',
      });
      expect(isVerbatimUntranslatedOutput('今天天气真好', '今天天气真好', 'en', 'zh-CN')).toBe(true);

      mocks.translate.mockResolvedValue({
        outcome: 'completed',
        translatedText: '今天天气真好，我们去散步吧。',
      });

      render(
        <TranslateWorkbench
          dstuMode={{
            resourceId: 'tr-5',
            session: makeSession({
              id: 'tr-5',
              srcLang: 'en',
              tgtLang: 'zh-CN',
              sourceText: '今天天气真好，我们去散步吧。',
              translatedText: '今天天气真好，我们去散步吧。',
            }),
            onSessionSave,
          }}
        />,
      );

      // Source mismatch warning banner appears with quick fix button
      const mismatchBanner = screen.getByTestId('translation-mismatch-warning-banner');
      expect(mismatchBanner).toHaveTextContent('检测到原文语言与所选源语言不一致');

      // Translating warns on mismatch AND flags verbatim echoed output
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'translation:actions.translate' }));
      });

      expect(showGlobalNotification).toHaveBeenCalledWith(
        'warning',
        '检测到原文语言与所选源语言不一致',
      );
      expect(showGlobalNotification).toHaveBeenCalledWith(
        'warning',
        '译文与原文相同，请确认源语言设置',
      );
      expect(screen.getByTestId('translation-verbatim-warning-banner')).toHaveTextContent(
        '译文与原文相同，请确认源语言设置',
      );

      // Keep the URL mocks installed until the delayed download cleanup has run.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        fireEvent.click(
          screen.getAllByRole('button', { name: 'translation:target_section.export' })[0]!,
        );
      });
      expect(createObjectUrlMock).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(createdDownloads[0]?.download).toMatch(/^translation_\d+\.md$/);
      await act(async () => { await vi.runOnlyPendingTimersAsync(); });
      expect(revokeObjectUrlMock).toHaveBeenCalledTimes(1);
      expect(revokeObjectUrlMock).toHaveBeenCalledWith(createdDownloads[0]?.href);

      // Verify local draft snapshot helper persists fr -> ja + sourceText/translatedText roles cleanly
      saveTranslationDraftSnapshot({
        id: 'tr-reload',
        srcLang: 'fr',
        tgtLang: 'ja',
        sourceText: 'Bonjour le monde',
        translatedText: 'こんにちは世界',
        updatedAt: Date.now(),
      });
      expect(readTranslationDraftSnapshot('tr-reload')).toMatchObject({
        srcLang: 'fr',
        tgtLang: 'ja',
        sourceText: 'Bonjour le monde',
        translatedText: 'こんにちは世界',
      });
    } finally {
      vi.useRealTimers();
      appendSpy.mockRestore();
      clickSpy.mockRestore();
      Object.defineProperty(URL, 'createObjectURL', { writable: true, value: originalCreateObjectUrl });
      Object.defineProperty(URL, 'revokeObjectURL', { writable: true, value: originalRevokeObjectUrl });
    }
  });

  it('persists cleared empty session on clear, clears local draft snapshot, and resets dirty checker to false', async () => {
    mocks.registerContentDirtyChecker.mockClear();
    const onSessionSave = vi.fn().mockResolvedValue(undefined);
    saveTranslationDraftSnapshot({
      id: 'tr-clear-1',
      srcLang: 'en',
      tgtLang: 'zh-CN',
      sourceText: 'Eigenvalues reveal the principal directions.',
      translatedText: '特征值揭示了主方向。',
      updatedAt: Date.now(),
    });

    render(
      <TranslateWorkbench
        dstuMode={{
          resourceId: 'tr-clear-1',
          session: makeSession({
            id: 'tr-clear-1',
            srcLang: 'en',
            tgtLang: 'zh-CN',
            sourceText: 'Eigenvalues reveal the principal directions.',
            translatedText: '特征值揭示了主方向。',
          }),
          onSessionSave,
        }}
      />,
    );

    const dirtyCheckerCall = mocks.registerContentDirtyChecker.mock.calls.find(
      (call) => call[0] === 'translation' && call[1] === 'tr-clear-1',
    );
    expect(dirtyCheckerCall).toBeDefined();
    const isDirty = dirtyCheckerCall![2] as () => boolean;
    expect(isDirty()).toBe(false);

    // Click Clear button (opens inline confirmation) then confirm Clear
    const initialClearButtons = screen.getAllByRole('button', { name: 'translation:actions.clear' });
    fireEvent.click(initialClearButtons[0]!);

    await act(async () => {
      const confirmButtons = screen.getAllByRole('button', { name: 'translation:actions.clear' });
      fireEvent.click(confirmButtons[0]!);
    });

    expect(onSessionSave).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'tr-clear-1',
        sourceText: '',
        translatedText: '',
      }),
    );
    expect(readTranslationDraftSnapshot('tr-clear-1')).toBeNull();
    expect(isDirty()).toBe(false);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });
});
