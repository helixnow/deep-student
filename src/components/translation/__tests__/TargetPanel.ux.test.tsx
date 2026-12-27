import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TargetPanel } from '../TargetPanel';

const card = vi.hoisted(() => ({ save: vi.fn(), queue: vi.fn(), notify: vi.fn() }));
vi.mock('@/services/ankiApiAdapter', () => ({ ankiApiAdapter: { saveAnkiCards: card.save } }));
vi.mock('@/components/anki/utils/queueSavedFlashcard', () => ({ queueSavedFlashcard: card.queue }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: card.notify }));

vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/translation/TranslationStreamRenderer', () => ({
  TranslationStreamRenderer: ({ content, placeholder }: { content: string; placeholder: string }) => (
    <div data-testid="mock-translation-stream">{content || placeholder}</div>
  ),
}));

vi.mock('../ComparisonView', () => ({
  ComparisonView: () => <div data-testid="mock-comparison-view" />,
}));

function renderTargetPanel(overrides: Partial<React.ComponentProps<typeof TargetPanel>> = {}) {
  return render(
    <TargetPanel
      sourceText=""
      srcLang="en"
      tgtLang="zh-CN"
      translatedText=""
      isTranslating={false}
      isSyncScroll={false}
      setIsSyncScroll={vi.fn()}
      isEditingTranslation={false}
      editedTranslation=""
      setEditedTranslation={vi.fn()}
      onCancelEdit={vi.fn()}
      onSaveEditedTranslation={vi.fn()}
      translationQuality={null}
      onRateTranslation={vi.fn()}
      targetCharCount={0}
      onEditTranslation={vi.fn()}
      onSpeak={vi.fn()}
      isSpeaking={false}
      onCopyResult={vi.fn()}
      onExportTranslation={vi.fn()}
      {...overrides}
    />,
  );
}

describe('TargetPanel 学习者交互体验', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    [{ kind: 'desktop', os: 'darwin' }, 'Win32', 'Windows NT', '⌘'],
    [{ kind: 'desktop', os: 'win32' }, 'MacIntel', 'Macintosh', 'Ctrl'],
    [{ kind: 'mobile', os: 'ios' }, 'iPad', 'iPad', '⌘'],
    [undefined, 'MacIntel', 'Macintosh', '⌘'],
    [undefined, 'Linux x86_64', 'Linux', 'Ctrl'],
    [undefined, undefined, undefined, 'Ctrl'],
  ] as const)('shows the save shortcut for shell %j and browser %s', (shell, platform, userAgent, modifier) => {
    vi.stubGlobal('__DS_PLATFORM__', shell);
    vi.stubGlobal('navigator', platform ? { platform, userAgent } : undefined);
    const save = vi.fn();
    renderTargetPanel({ isEditingTranslation: true, editedTranslation: '你好', onSaveEditedTranslation: save });
    fireEvent.click(screen.getByTitle((title) => title.endsWith(` · ${modifier} + Enter`)));
    expect(save).toHaveBeenCalledOnce();
  });

  it('keeps delayed bilingual clipboard feedback out of the single-language view', async () => {
    let resolve!: (value: boolean) => void;
    const result = new Promise<boolean>(done => { resolve = done; });
    renderTargetPanel({ sourceText: 'One.', translatedText: '一。', onCopyResult: () => result });
    fireEvent.click(screen.getByTestId('translation-comparison-toggle'));
    fireEvent.click(screen.getByTestId('translation-copy-btn'));
    fireEvent.click(screen.getByTestId('translation-comparison-toggle'));
    await act(async () => resolve(true));
    expect(screen.getByTestId('translation-copy-btn')).toHaveAccessibleName('translation:target_section.copy');
  });

  it('copies aligned paragraphs in comparison view and only the translation in single view', () => {
    const onCopyResult = vi.fn();
    renderTargetPanel({ sourceText: 'One.\n\nTwo.', translatedText: '一。\n\n二。', onCopyResult });
    fireEvent.click(screen.getByTestId('translation-comparison-toggle'));
    fireEvent.click(screen.getByTestId('translation-copy-btn'));
    expect(onCopyResult).toHaveBeenLastCalledWith('One.\n一。\n\nTwo.\n二。');
    fireEvent.click(screen.getByTestId('translation-comparison-toggle'));
    fireEvent.click(screen.getByTestId('translation-copy-btn'));
    expect(onCopyResult).toHaveBeenLastCalledWith('一。\n\n二。');
  });

  it('空态区分无原文引导与原文已就绪快捷键提示', () => {
    const { rerender } = renderTargetPanel({ sourceText: '', translatedText: '' });
    expect(screen.getByTestId('translation-empty-hint').textContent).toContain(
      'translation:target_section.empty_subhint',
    );

    rerender(
      <TargetPanel
        sourceText="Spaced repetition improves retention."
        srcLang="en"
        tgtLang="zh-CN"
        translatedText=""
        isTranslating={false}
        isSyncScroll={false}
        setIsSyncScroll={vi.fn()}
        isEditingTranslation={false}
        editedTranslation=""
        setEditedTranslation={vi.fn()}
        onCancelEdit={vi.fn()}
        onSaveEditedTranslation={vi.fn()}
        translationQuality={null}
        onRateTranslation={vi.fn()}
        targetCharCount={0}
        onEditTranslation={vi.fn()}
        onSpeak={vi.fn()}
        isSpeaking={false}
        onCopyResult={vi.fn()}
        onExportTranslation={vi.fn()}
      />,
    );
    expect(screen.getByTestId('translation-empty-hint').textContent).toContain(
      'translation:target_section.ready_to_translate',
    );
  });

  it('流式翻译态依次展示准备中与实时生成字数胶囊', () => {
    const { rerender } = renderTargetPanel({ isTranslating: true, translatedText: '' });
    expect(screen.getByTestId('translation-target-header')).toContainElement(screen.getByTestId('translation-streaming-pill'));
    expect(screen.getByTestId('translation-streaming-pill').textContent).toContain(
      'translation:target_section.streaming_preparing',
    );

    rerender(
      <TargetPanel
        sourceText="Hello"
        srcLang="en"
        tgtLang="zh-CN"
        translatedText="间隔重复提升记忆"
        isTranslating={true}
        isSyncScroll={false}
        setIsSyncScroll={vi.fn()}
        isEditingTranslation={false}
        editedTranslation=""
        setEditedTranslation={vi.fn()}
        onCancelEdit={vi.fn()}
        onSaveEditedTranslation={vi.fn()}
        translationQuality={null}
        onRateTranslation={vi.fn()}
        targetCharCount={8}
        onEditTranslation={vi.fn()}
        onSpeak={vi.fn()}
        isSpeaking={false}
        onCopyResult={vi.fn()}
        onExportTranslation={vi.fn()}
      />,
    );
    expect(screen.getByTestId('translation-streaming-pill').textContent).toContain(
      'translation:target_section.streaming_live',
    );
  });

  it('点击复制按钮后就地展示已复制微反馈胶囊', () => {
    const onCopyResult = vi.fn();
    renderTargetPanel({ translatedText: '译文内容', onCopyResult });

    const copyBtn = screen.getByTestId('translation-copy-btn');
    fireEvent.click(copyBtn);
    expect(onCopyResult).toHaveBeenCalledTimes(1);
    expect(copyBtn.textContent).toContain('translation:target_section.copied_short');
  });

  it('生词卡已保存但尚未确认入队时，不显示成功勾选或覆盖重试提示', async () => {
    card.save.mockResolvedValueOnce({ cardIdMappings: [{ persistedId: 'stored-word' }] });
    card.queue.mockResolvedValueOnce(false);
    renderTargetPanel({ sourceText: 'ephemeral', translatedText: '短暂的' });
    const save = screen.getByTestId('translation-save-flashcard-btn');
    fireEvent.click(save);
    await waitFor(() => expect(card.queue).toHaveBeenCalledWith('stored-word', expect.any(Function)));
    await waitFor(() => expect(save).toBeEnabled());
    expect(card.notify).not.toHaveBeenCalled();
    expect(save).not.toHaveTextContent('translation:target_section.saved_as_flashcard_short');
    expect(card.save).toHaveBeenCalledOnce();
    expect(save).toHaveAccessibleName('translation:target_section.retry_flashcard_queue');
    const retry = card.queue.mock.calls[0][1];
    card.queue.mockResolvedValueOnce(true);
    fireEvent.click(save);
    await waitFor(() => expect(save).toHaveAccessibleName('translation:target_section.saved_as_flashcard_short'));
    expect(save).toBeDisabled();
    await retry();
    expect(card.save).toHaveBeenCalledOnce();
    expect(card.queue.mock.calls.map(([id]) => id)).toEqual(['stored-word', 'stored-word']);
    expect(card.notify).toHaveBeenCalledWith('success', expect.any(String), undefined, {
      replaceKey: 'flashcard-queue:stored-word',
    });
  });

  it('翻译结果区提供「存为生词闪卡」快捷按钮并触发回调与成功态反馈', async () => {
    const onSaveAsFlashcard = vi.fn(async () => undefined);
    renderTargetPanel({
      sourceText: 'ephemeral',
      translatedText: '短暂的；转瞬即逝的',
      onSaveAsFlashcard,
    });

    const saveBtn = screen.getByTestId('translation-save-flashcard-btn');
    fireEvent.click(saveBtn);
    expect(onSaveAsFlashcard).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('translation-target-more-btn'));
    expect(screen.getByTestId('translation-save-flashcard-mobile-btn')).toBeInTheDocument();
  });

  it('过期提示条提供非破坏性选项（另存新版本 / 重新翻译 / 保留当前译文）而非单一覆盖 CTA', () => {
    const onSaveAsNewVersion = vi.fn();
    const onRetranslate = vi.fn();
    const onKeepCurrentTranslation = vi.fn();
    renderTargetPanel({
      sourceText: 'Updated source text',
      translatedText: 'Completed English draft',
      isOutdated: true,
      onSaveAsNewVersion,
      onRetranslate,
      onKeepCurrentTranslation,
    });

    expect(screen.getByTestId('translation-outdated-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('translation-outdated-save-new-version-btn'));
    expect(onSaveAsNewVersion).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('translation-outdated-retranslate-btn'));
    expect(onRetranslate).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('translation-outdated-keep-current-btn'));
    expect(onKeepCurrentTranslation).toHaveBeenCalledTimes(1);
  });

  it('移动端与窄容器始终外露单一「段落对照」切换按钮且不在「更多」菜单重复', () => {
    renderTargetPanel({
      sourceText: 'First paragraph.\n\nSecond paragraph.',
      translatedText: '第一段。\n\n第二段。',
    });

    const header = screen.getByTestId('translation-target-header');
    expect(header.className).not.toMatch(/(?:^|\s)hidden(?:\s|$)/);

    const toggleButtons = screen.getAllByRole('button', { name: 'translation:comparison.toggle' });
    expect(toggleButtons).toHaveLength(1);
    fireEvent.click(toggleButtons[0]);
    expect(screen.getByTestId('mock-comparison-view')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('translation-target-more-btn'));
    expect(screen.queryByRole('menuitem', { name: 'translation:comparison.toggle' })).toBeNull();
  });
});
