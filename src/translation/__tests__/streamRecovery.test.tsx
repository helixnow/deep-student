import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isContentDirty, saveContentNow } from '@/shared/content/contentDirtyRegistry';
import { useTranslationStreamBridge } from '../translationStreamBridge';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import type { TranslationSession } from '@/dstu/adapters/translationDstuAdapter';
import { TranslateWorkbench, readPersistedWorkbenchState } from '@/components/TranslateWorkbench';
import { readTranslationDraftSnapshot } from '../sessionPrefs';
import { useTranslationStream } from '../useTranslationStream';

type Listener = (event: { payload: Record<string, unknown> }) => void;
const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
const savedCards = vi.hoisted(() => vi.fn(async (_input: { cards: { front: string; back: string }[] }) => ({ savedIds: ['test-card'] })));
vi.mock('@/services/ankiApiAdapter', () => ({ ankiApiAdapter: { saveAnkiCards: savedCards } }));
vi.mock('@/components/anki/utils/queueSavedFlashcard', () => ({ queueSavedFlashcard: async () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: ipc.listen }));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: vi.fn(async () => true) }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/tauriApi', () => ({ TauriAPI: { getSetting: async () => null } }));
vi.mock('@/utils/settingsApi', () => ({ getSetting: async () => null, saveSetting: async () => {} }));
vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children, viewportRef }: React.PropsWithChildren<{ viewportRef?: React.Ref<HTMLDivElement> }>) =>
    <div ref={viewportRef} className="scroll-area--native">{children}</div>,
}));
vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
vi.mock('react-i18next', async (original) => {
  const t = (key: string) => key;
  return { ...(await original<typeof import('react-i18next')>()), useTranslation: () => ({ t, i18n: { language: 'en-US' } }) };
});

const request = { text: 'Hello', src_lang: 'auto', tgt_lang: 'zh-CN' };
const original: TranslationSession = {
  id: 'tr_recovery', sourceText: request.text, translatedText: '已校对', srcLang: 'auto', tgtLang: 'zh-CN',
  createdAt: 1, updatedAt: 2,
};
let listeners: Listener[];
const emit = (payload: Record<string, unknown>, listener = listeners.at(-1)!) => {
  listener({ payload });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => window.setTimeout(() => fn(Date.now()), 16));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
  vi.mocked(showGlobalNotification).mockClear();
  listeners = [];
  ipc.listen.mockReset().mockImplementation(async (_channel: string, listener: Listener) => {
    if (_channel.startsWith('translation_stream_')) listeners.push(listener);
    return vi.fn();
  });
  ipc.invoke.mockReset().mockImplementation((command: string) =>
    command === 'translate_text_stream' ? new Promise(() => {}) : Promise.resolve(null),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('translation terminal delivery', () => {
  it('recovers the authoritative IPC result after a lost complete event instead of saving the first chunk', async () => {
    ipc.invoke.mockImplementationOnce(async (_command, { request: { session_id } }) => {
      emit({ type: 'data', chunk: '第', char_count: 1, word_count: 1, detected_lang: 'en' });
      return { session_id, id: session_id, translated_text: '第一段\n\n尾段🎯' };
    });
    const { result } = renderHook(() => useTranslationStream());
    await act(async () => {
      const pending = result.current.startTranslation(request);
      await vi.advanceTimersByTimeAsync(3100);
      expect(await pending).toMatchObject({ outcome: 'completed', translatedText: '第一段\n\n尾段🎯' });
    });
    expect(result.current).toMatchObject({ detectedLang: 'en', charCount: 8, wordCount: 2, isPartialResult: false });
  });

  it('treats a null IPC response as cancellation when the cancellation event was dropped', async () => {
    ipc.invoke.mockImplementationOnce(async () => {
      emit({ type: 'data', chunk: '部分', char_count: 2, word_count: 1 });
      return null;
    });
    const { result } = renderHook(() => useTranslationStream());
    await act(async () => {
      const pending = result.current.startTranslation(request);
      await vi.advanceTimersByTimeAsync(3100);
      expect(await pending).toEqual({ outcome: 'cancelled', translatedText: '部分' });
    });
    expect(result.current).toMatchObject({ charCount: 2, isPartialResult: true });
  });

  it('keeps final counts and detection when all data and completion arrive before the first frame', async () => {
    const { result } = renderHook(() => useTranslationStream());
    await act(async () => {
      const pending = result.current.startTranslation(request);
      await Promise.resolve();
      emit({ type: 'data', chunk: '你', char_count: 1, word_count: 1, detected_lang: 'en' });
      emit({ type: 'data', chunk: '你', char_count: 1, word_count: 1 });
      emit({ type: 'data', chunk: ' 好🎯', char_count: 4, word_count: 2 });
      emit({ type: 'complete', id: 'done' });
      await pending;
    });
    expect(result.current).toMatchObject({ translatedText: '你 好🎯', detectedLang: 'en', charCount: 4, wordCount: 2 });
  });

  it('ignores a late event and a late invoke response after stop and immediate retry', async () => {
    let resolveOld!: (value: unknown) => void;
    ipc.invoke.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
    const { result } = renderHook(() => useTranslationStream());
    await act(async () => {
      const first = result.current.startTranslation(request);
      await Promise.resolve();
      emit({ type: 'data', chunk: '旧', char_count: 1 });
      void result.current.cancelTranslation();
      const second = result.current.startTranslation(request);
      await Promise.resolve();
      emit({ type: 'complete', translated_text: '错误的迟到正文' }, listeners[0]);
      resolveOld({ translated_text: '迟到' });
      emit({ type: 'data', chunk: '新', char_count: 1 });
      emit({ type: 'complete', translated_text: '新结果' });
      expect(await first).toEqual({ outcome: 'cancelled', translatedText: '旧' });
      expect(await second).toMatchObject({ outcome: 'completed', translatedText: '新结果' });
    });
    expect(result.current.translatedText).toBe('新结果');
  });
});

function mountWorkbench() {
  const save = vi.fn(async (_session: TranslationSession) => {});
  const view = (session: TranslationSession) => <TranslateWorkbench dstuMode={{ session, resourceId: session.id, onSessionSave: save }} />;
  const dom = render(view(original));
  const source = screen.getByDisplayValue(original.sourceText);
  const translate = () => fireEvent.keyDown(source, { key: 'Enter', ctrlKey: true });
  return { source, translate, save, refresh: (session: TranslationSession) => dom.rerender(view(session)) };
}

describe('workbench with the real translation stream', () => {
  it('keeps a partial translation out of autosave and history when editing, stopping and retrying', async () => {
    const { source, translate, save, refresh } = mountWorkbench();
    await act(async () => { translate(); });
    await act(async () => {
      emit({ type: 'data', chunk: '未完成', char_count: 3 });
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(document.querySelector('.translation-stream-renderer')?.textContent).toContain('未完成');
    fireEvent.change(source, { target: { value: 'Edited input' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(180); });
    expect(save.mock.lastCall?.[0]).toMatchObject({ translatedText: '已校对', sourceText: 'Edited input' });
    expect(readTranslationDraftSnapshot(original.id)?.translatedText).toBe('已校对');
    refresh(save.mock.lastCall![0]);
    await act(async () => {
      emit({ type: 'data', chunk: '的尾部', char_count: 6 });
      fireEvent.keyDown(source, { key: 'Escape' });
    });
    expect(screen.getByText('未完成的尾部')).toBeInTheDocument();
    expect(screen.getByText('translation:workbench_ui.cancelled_partial')).toBeInTheDocument();
    await act(async () => { translate(); });
    await act(async () => { emit({ type: 'complete', translated_text: '重试成功' }); });
    expect(save.mock.lastCall?.[0].translatedText).toBe('重试成功');
    expect(readPersistedWorkbenchState([original.id])?.versionHistory.map(v => v.translatedText)).toEqual(['已校对']);
  });

  it('keeps the prior result available if a request fails before its first chunk', async () => {
    const { translate, save } = mountWorkbench();
    await act(async () => { translate(); });
    await act(async () => { emit({ type: 'error', message: 'offline' }); });
    expect(screen.getByText('已校对')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('offline');
    expect(save).not.toHaveBeenCalled();
  });
});

it('protects a manually edited target after saving, reopening and restoring the archived version', async () => {
  const { save } = mountWorkbench();
  fireEvent.click(screen.getByRole('button', { name: 'translation:target_section.edit' }));
  const editor = screen.getByRole('textbox', { name: 'translation:target_section.edit' });
  fireEvent.change(editor, { target: { value: '精修版' } });
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true }); });
  const saved = save.mock.lastCall![0];
  cleanup();
  localStorage.clear();
  render(<TranslateWorkbench dstuMode={{ session: saved, resourceId: saved.id, onSessionSave: save }} />);
  const source = screen.getByDisplayValue(original.sourceText);
  await act(async () => { fireEvent.keyDown(source, { key: 'Enter', ctrlKey: true }); });
  expect(listeners).toHaveLength(0);
  await act(async () => { fireEvent.click(screen.getByText('translation:workbench_ui.confirm_retranslate')); });
  await act(async () => { emit({ type: 'complete', translated_text: '新结果' }); });
  await act(async () => { fireEvent.click(screen.getByTestId('translation-restore-previous-banner-button')); });
  expect(screen.getByText('精修版')).toBeInTheDocument();
  fireEvent.keyDown(source, { key: 'Enter', ctrlKey: true });
  expect(screen.getByText('translation:workbench_ui.confirm_retranslate')).toBeInTheDocument();
  expect(listeners).toHaveLength(1);
});

it('does not auto-translate an unfinished input method composition even after the debounce interval', async () => {
  localStorage.setItem('translation.workbench.prefs', JSON.stringify({ autoTranslate: true }));
  const { source } = mountWorkbench();
  fireEvent.compositionStart(source);
  fireEvent.change(source, { target: { value: 'nihao' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(listeners).toHaveLength(0);
  fireEvent.change(source, { target: { value: '你好' } });
  fireEvent.compositionEnd(source);
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  expect(listeners).toHaveLength(1);
  expect(ipc.invoke).toHaveBeenCalledWith('translate_text_stream', expect.objectContaining({
    request: expect.objectContaining({ text: '你好' }),
  }));
});

it('does not swap to the previous automatic detection after replacing the source', async () => {
  const { source, translate, save } = mountWorkbench();
  await act(async () => { translate(); });
  await act(async () => { emit({ type: 'complete', translated_text: '你好', detected_lang: 'en' }); });
  fireEvent.change(source, { target: { value: '東京の天気はとてもいいです' } });
  fireEvent.keyDown(source, { ctrlKey: true, shiftKey: true, key: 's' });
  expect(save.mock.lastCall![0]).toMatchObject({ srcLang: 'zh-CN', tgtLang: 'ja' });
});

it('retains the final segment in view only if the reader was already following the stream', async () => {
  const { translate } = mountWorkbench();
  await act(async () => { translate(); });
  const target = document.querySelector<HTMLElement>('[data-translation-scroll="target"]')!;
  Object.defineProperties(target, {
    scrollHeight: { configurable: true, value: 720 },
    clientHeight: { configurable: true, value: 150 },
  });
  await act(async () => { emit({ type: 'complete', translated_text: '尾段'.repeat(500) }); });
  expect(target.scrollTop).toBeGreaterThanOrEqual(570);
  await act(async () => { translate(); });
  target.scrollTop = 50;
  fireEvent.scroll(target);
  await act(async () => { emit({ type: 'complete', translated_text: '结尾'.repeat(300) }); });
  expect(target.scrollTop).toBe(50);
});

it('drops the previous copy indicator when a new translation arrives', async () => {
  const { translate } = mountWorkbench();
  await act(async () => { fireEvent.click(screen.getByTestId('translation-copy-btn')); });
  expect(screen.getByTestId('translation-copy-btn')).toHaveAccessibleName('translation:target_section.copied');
  await act(async () => { translate(); });
  await act(async () => { emit({ type: 'complete', translated_text: '从未复制' }); });
  expect(screen.getByTestId('translation-copy-btn')).toHaveAccessibleName('translation:target_section.copy');
});

it('preserves the tail of an existing long source during a small edit and never cuts a surrogate pair', async () => {
  const long = '甲'.repeat(50002) + '末行';
  const save = vi.fn(async (_session: TranslationSession) => {});
  render(<TranslateWorkbench dstuMode={{
    session: { ...original, sourceText: long }, resourceId: original.id, onSessionSave: save,
  }} />);
  const source = document.querySelector<HTMLTextAreaElement>('[data-translation-scroll="source"]')!;
  fireEvent.change(source, { target: { value: long.slice(1) } });
  await act(async () => { await vi.advanceTimersByTimeAsync(180); });
  expect.soft(save.mock.lastCall![0].sourceText.endsWith('末行')).toBe(true);
  fireEvent.change(source, { target: { value: '短文' } });
  const full = '甲'.repeat(49999) + '🎯';
  fireEvent.change(source, { target: { value: full } });
  expect(source.value.endsWith('🎯')).toBe(true);
});

it('preserves the prior version when an interrupted preview is discarded and keeps it out of ratings', async () => {
  const { save, translate } = mountWorkbench();
  await act(async () => { translate(); });
  await act(async () => {
    emit({ type: 'data', chunk: '部分译文', char_count: 4 });
    emit({ type: 'error', message: 'network interrupted' });
  });
  expect(screen.getByText('部分译文')).toBeInTheDocument();
  expect(screen.queryAllByRole('button', { name: 'translation:panel_ux.rate_star' })).toHaveLength(0);
  fireEvent.click(screen.getByText('translation:workbench_ui.discard_partial'));
  expect(screen.getByText('已校对')).toBeInTheDocument();
  expect(screen.queryByText('network interrupted')).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it('does not promote the last delta to a success when both terminal channels are missing', async () => {
  ipc.invoke.mockImplementationOnce(async () => {
    emit({ type: 'data', chunk: 'partial', char_count: 7 });
    return undefined;
  });
  const { result } = renderHook(() => useTranslationStream());
  await act(async () => {
    const pending = expect(result.current.startTranslation(request)).rejects.toThrow('translation:errors.stream_incomplete');
    await vi.advanceTimersByTimeAsync(3100);
    await pending;
  });
  expect(result.current).toMatchObject({ translatedText: 'partial', isPartialResult: true, isTranslating: false });
});

it('refuses an oversized edit without cutting off existing text, but can import a full prefix into an empty field', () => {
  const { source } = mountWorkbench();
  const full = 'a'.repeat(49999) + '🎯';
  fireEvent.change(source, { target: { value: full + 'x' } });
  expect(source).toHaveValue(original.sourceText);
  fireEvent.change(source, { target: { value: '' } });
  fireEvent.change(source, { target: { value: full + 'x' } });
  expect(source).toHaveValue(full);
});

it('does not replace newer typing with a late file or claim an oversized rejected import succeeded', async () => {
  const { source } = mountWorkbench();
  vi.stubGlobal('FileReader', class {
    onload?: (e: { target: { result: string } }) => void;
    readAsDataURL() { this.onload?.({ target: { result: 'data:text/plain;base64,QQ==' } }); }
  });
  const dropText = () => fireEvent.drop(source, { dataTransfer: { files: [new File(['A'], 'draft.txt')] } });
  ipc.invoke.mockResolvedValueOnce('A');
  dropText();
  expect(ipc.invoke).toHaveBeenCalledWith('parse_document_from_base64', { fileName: 'draft.txt', base64Content: 'QQ==' });
  fireEvent.change(source, { target: { value: '刚输入的原文' } });
  await act(async () => { await Promise.resolve(); });
  expect.soft(source).toHaveValue('刚输入的原文');
  vi.mocked(showGlobalNotification).mockClear();
  ipc.invoke.mockResolvedValueOnce('甲'.repeat(50001));
  await act(async () => { dropText(); });
  expect(showGlobalNotification).toHaveBeenCalledWith('warning', 'translation:errors.edit_too_long');
  expect(showGlobalNotification).not.toHaveBeenCalledWith('success', 'translation:toast.parse_success');
});

it('does not promote an interrupted preview through a swap or offer a fictitious completed version', async () => {
  const { source, translate, save } = mountWorkbench();
  await act(async () => { translate(); });
  await act(async () => {
    emit({ type: 'data', chunk: '临时', char_count: 2, detected_lang: 'en' });
    emit({ type: 'cancelled' });
  });
  fireEvent.keyDown(source, { ctrlKey: true, shiftKey: true, key: 's' });
  expect(source).toHaveValue(original.sourceText);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('translation:workbench_ui.discard_partial'));
  expect(screen.queryByTestId('translation-previous-version-banner')).toBeNull();
});

it.each([[360, 740], [430, 900], [667, 360], [844, 390], [480, 600]])(
  'keeps the source, copy and target editing actions reachable in a %i × %i container',
  async (width, height) => {
    const translatedText = 'Long English sentence. 中文段落。'.repeat(100) + '末行🎯';
    render(
      <ContainerSizeProvider width={width} height={height}>
        <TranslateWorkbench dstuMode={{ resourceId: original.id, session: { ...original, translatedText } }} />
      </ContainerSizeProvider>,
    );
    const source = screen.getByRole('textbox', { name: 'translation:source_section.title' });
    expect(source.closest('.overflow-y-auto')).not.toBeNull();
    expect(document.querySelector('[data-translation-scroll="target"]')).toHaveTextContent('末行🎯');
    await act(async () => { fireEvent.click(screen.getByTestId('translation-copy-btn')); });
    expect(copyTextToClipboard).toHaveBeenLastCalledWith(translatedText);
    fireEvent.click(screen.getByTestId('translation-target-more-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'translation:target_section.edit' }));
    const editor = screen.getByRole('textbox', { name: 'translation:target_section.edit' });
    expect(editor).toHaveFocus();
    fireEvent.keyDown(editor, { key: 'Escape', isComposing: true });
    expect(editor).toHaveFocus();
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'translation:target_section.edit' })).toBeNull();
    expect(screen.getByTestId('translation-target-more-btn')).toHaveFocus();
  },
);

it('counts code points consistently when the user reviews a preview and saves via the close handler', async () => {
  const { translate, source, save } = mountWorkbench();
  await act(async () => { translate(); });
  await act(async () => {
    emit({ type: 'data', chunk: '部分🎯', char_count: 3 });
    emit({ type: 'cancelled' });
  });
  expect(screen.getByTestId('translation-target-header')).toHaveTextContent('· 3');
  fireEvent.click(screen.getByRole('button', { name: 'translation:workbench_ui.edit_partial' }));
  const editor = screen.getByRole('textbox', { name: 'translation:target_section.edit' });
  expect(editor).toHaveValue('部分🎯');
  fireEvent.change(source, { target: { value: 'Revised source' } });
  fireEvent.change(editor, { target: { value: '全文🎯' } });
  expect(isContentDirty('translation', original.id)).toBe(true);
  expect(await saveContentNow('translation', original.id)).toBe(true);
  expect(isContentDirty('translation', original.id)).toBe(false);
  cleanup();
  await vi.advanceTimersByTimeAsync(500);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.lastCall![0]).toMatchObject({
    translatedText: '全文🎯', sourceText: 'Revised source',
    lastTranslatedMeta: { manuallyEdited: true, sourceText: 'Revised source' },
  });
});

it('publishes the confirmed counts again after dropping the incomplete stream', async () => {
  const { translate } = mountWorkbench();
  await act(async () => { translate(); });
  await act(async () => {
    emit({ type: 'data', chunk: '半', char_count: 1 });
    emit({ type: 'cancelled' });
  });
  fireEvent.click(screen.getByText('translation:workbench_ui.discard_partial'));
  expect(useTranslationStreamBridge.getState().snapshots[original.id]).toMatchObject({
    translatedText: '已校对', charCount: 3, wordCount: 1, isPartialResult: false,
  });
});

it('cancels the previous record on a keyed switch and ignores its late events', async () => {
  const save = vi.fn();
  const view = (session: TranslationSession) => (
    <TranslateWorkbench key={session.id} dstuMode={{ resourceId: session.id, session, onSessionSave: save }} />
  );
  const { rerender } = render(view(original));
  await act(async () => { fireEvent.keyDown(screen.getByDisplayValue('Hello'), { key: 'Enter', ctrlKey: true }); });
  await act(async () => { emit({ type: 'data', chunk: '旧记录', char_count: 3 }); });
  rerender(view({ ...original, id: 'tr_second', sourceText: 'Second', translatedText: '新记录' }));
  expect(ipc.invoke).toHaveBeenCalledWith('cancel_stream', expect.objectContaining({
    streamEventName: expect.stringMatching(/^translation_stream_/),
  }));
  await act(async () => { emit({ type: 'complete', translated_text: '迟到的终态' }, listeners[0]); });
  expect(screen.getByText('新记录')).toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();
  expect(useTranslationStreamBridge.getState().snapshots[original.id]).toBeUndefined();
});

it('cancels an idle provider and keeps the preview available on timeout', async () => {
  const { result } = renderHook(() => useTranslationStream());
  await act(async () => {
    const pending = expect(result.current.startTranslation(request)).rejects.toThrow('translation:errors.timeout');
    await Promise.resolve();
    emit({ type: 'data', chunk: '开头', char_count: 2 });
    await vi.advanceTimersByTimeAsync(120001);
    await pending;
  });
  expect(result.current).toMatchObject({ translatedText: '开头', isPartialResult: true, isTranslating: false });
  expect(ipc.invoke).toHaveBeenCalledWith('cancel_stream', {
    streamEventName: expect.stringMatching(/^translation_stream_/),
  });
});

describe('document replacement and interrupted output', () => {
  beforeEach(() => {
    vi.stubGlobal('FileReader', class {
      onload?: (e: { target: { result: string } }) => void;
      readAsDataURL() { this.onload?.({ target: { result: 'data:text/plain;base64,QQ==' } }); }
    });
  });

  const drop = (source: HTMLElement, text: string) => {
    ipc.invoke.mockResolvedValueOnce(text);
    fireEvent.drop(source, { dataTransfer: { files: [new File(['A'], 'same.txt')] } });
  };

  it('does not replace or save an existing draft for a blank document', async () => {
    const { source, save } = mountWorkbench();
    await act(async () => { drop(source, ' \r\n\n '); });
    await vi.advanceTimersByTimeAsync(200);
    expect(source).toHaveValue(original.sourceText);
    expect(save).not.toHaveBeenCalled();
    expect(showGlobalNotification).not.toHaveBeenCalledWith('success', 'translation:toast.parse_success');
    expect(showGlobalNotification).toHaveBeenCalledWith('warning', expect.any(String));
  });

  it('rejects a file over the limit even when the original is empty, without saving an incomplete prefix', async () => {
    const save = vi.fn();
    render(<TranslateWorkbench dstuMode={{
      resourceId: original.id, session: { ...original, sourceText: '', translatedText: '' }, onSessionSave: save,
    }} />);
    const source = screen.getByLabelText('translation:source_section.title');
    await act(async () => { drop(source, '甲'.repeat(49999) + '🎯尾'); });
    await vi.advanceTimersByTimeAsync(200);
    expect((source as HTMLTextAreaElement).value.length).toBe(0);
    expect(save).not.toHaveBeenCalled();
    expect(showGlobalNotification).not.toHaveBeenCalledWith('success', 'translation:toast.parse_success');
  });

  it('cancels the old stream only when a replacement document was actually accepted', async () => {
    const { source, save, translate } = mountWorkbench();
    await act(async () => { translate(); });
    await act(async () => { emit({ type: 'data', chunk: 'A草稿', char_count: 3 }); });
    await act(async () => { drop(source, ''); });
    expect(ipc.invoke).not.toHaveBeenCalledWith('cancel_stream', expect.anything());
    await act(async () => { drop(source, 'B的新原文'); });
    expect(ipc.invoke).toHaveBeenCalledWith('cancel_stream', expect.objectContaining({
      streamEventName: expect.stringMatching(/^translation_stream_/),
    }));
    await act(async () => {
      emit({ type: 'complete', translated_text: '迟到A' }, listeners[0]);
      await vi.advanceTimersByTimeAsync(180);
    });
    expect(screen.getByText('已校对')).toBeInTheDocument();
    expect(save.mock.lastCall![0]).toMatchObject({ sourceText: 'B的新原文', translatedText: '已校对' });
    expect(useTranslationStreamBridge.getState().snapshots[original.id]).toMatchObject({
      translatedText: '已校对', isTranslating: false, isPartialResult: false,
    });
    await act(async () => { translate(); });
    await act(async () => { emit({ type: 'complete', translated_text: 'B的译文' }); });
    expect(save.mock.lastCall![0]).toMatchObject({ sourceText: 'B的新原文', translatedText: 'B的译文' });
  });

  it('rejects an old completion queued behind a successful replacement in the same turn', async () => {
    const { source, save, translate } = mountWorkbench();
    await act(async () => { translate(); });
    await act(async () => {
      drop(source, 'Next document');
      emit({ type: 'complete', translated_text: '迟到的上一份译文' });
      await vi.advanceTimersByTimeAsync(180);
    });
    expect(source).toHaveValue('Next document');
    expect(save.mock.lastCall?.[0]).toMatchObject({ sourceText: 'Next document', translatedText: original.translatedText });
    expect(screen.queryByText('迟到的上一份译文')).toBeNull();
  });

  it('does not mark a cancelled preview as done or offer to export or study it as a finished translation', async () => {
    const { translate } = mountWorkbench();
    await act(async () => { translate(); });
    await act(async () => {
      emit({ type: 'data', chunk: '半句', char_count: 2 });
      emit({ type: 'cancelled' });
    });
    expect.soft(useTranslationStreamBridge.getState().snapshots[original.id].phase).not.toBe('done');
    expect.soft(screen.getByLabelText('translation:target_section.export')).toBeDisabled();
    expect.soft(screen.getByTestId('translation-save-flashcard-btn')).toBeDisabled();
    fireEvent.click(screen.getByTestId('translation-target-more-btn'));
    expect(screen.getByRole('menuitem', { name: 'translation:target_section.export' })).toBeDisabled();
    expect(screen.getByTestId('translation-save-flashcard-mobile-btn')).toBeDisabled();
  });

  it('does not auto-submit the old draft while another file is being read', async () => {
    localStorage.setItem('translation.workbench.prefs', JSON.stringify({ autoTranslate: true }));
    const { source } = mountWorkbench();
    fireEvent.change(source, { target: { value: 'Old draft' } });
    let resolveParse!: (s: string) => void;
    ipc.invoke.mockReturnValueOnce(new Promise<string>(resolve => { resolveParse = resolve; }));
    fireEvent.drop(source, { dataTransfer: { files: [new File(['A'], 'same.txt')] } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(listeners).toHaveLength(0);
    await act(async () => { resolveParse('Replacement'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(listeners).toHaveLength(1);
    expect(ipc.invoke).toHaveBeenCalledWith('translate_text_stream', expect.objectContaining({
      request: expect.objectContaining({ text: 'Replacement' }),
    }));
  });

  it('can choose a document by keyboard or touch without a drag gesture', async () => {
    const session = { ...original, sourceText: '', translatedText: '' };
    render(<TranslateWorkbench dstuMode={{ session, resourceId: session.id }} />);
    const upload = screen.getByRole('button', { name: 'translation:source_section.upload_file' });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const open = vi.spyOn(input, 'click').mockImplementation(() => {});
    upload.focus();
    fireEvent.click(upload);
    expect(open).toHaveBeenCalledOnce();
    expect(input.accept).toContain('.docx');
    ipc.invoke.mockResolvedValueOnce('Document content');
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['A'], 'same.txt')] } });
    });
    expect(screen.getByDisplayValue('Document content')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Document content')).toHaveFocus();
    expect(input.value).toBe('');
  });
});

function captureMarkdown() {
  const downloads: string[] = [];
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: () => 'blob:translation', revokeObjectURL: vi.fn(),
  }));
  vi.stubGlobal('Blob', class {
    constructor(parts: string[]) { downloads.push(parts.join('')); }
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  return { downloads, click };
}

it('exports the confirmed source and translation together if translating the replacement fails', async () => {
  const { source, translate } = mountWorkbench();
  const { downloads, click } = captureMarkdown();
  try {
    fireEvent.change(source, { target: { value: 'An unrelated replacement' } });
    await act(async () => { translate(); });
    await act(async () => { emit({ type: 'error', message: 'no connection' }); });
    fireEvent.click(screen.getByLabelText('translation:target_section.export'));
    expect(downloads[0]).toContain(original.sourceText);
    expect(downloads[0]).toContain(original.translatedText);
    expect(downloads[0]).not.toContain('An unrelated replacement');
  } finally {
    click.mockRestore();
  }
});

it('does not send an orphan cancel to the host when stopped before listener registration finishes', async () => {
  const dispose = vi.fn();
  let ready!: () => void;
  ipc.listen.mockReturnValueOnce(new Promise(resolve => { ready = () => resolve(dispose); }));
  const { result } = renderHook(() => useTranslationStream());
  await act(async () => {
    const pending = result.current.startTranslation(request);
    await result.current.cancelTranslation();
    ready();
    expect(await pending).toMatchObject({ outcome: 'cancelled' });
  });
  expect(dispose).toHaveBeenCalledOnce();
  expect(ipc.invoke).not.toHaveBeenCalled();
});

it('moves keyboard focus to the clear confirmation and returns it on Escape', () => {
  mountWorkbench();
  const button = screen.getAllByRole('button', { name: 'translation:actions.clear' })[0]!;
  button.focus();
  fireEvent.click(button);
  const confirmation = screen.getAllByRole('alertdialog')[0]!;
  expect(confirmation).toContainElement(document.activeElement as HTMLElement);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: 'translation:actions.clear' })[0]).toHaveFocus();
});

it('times out a stuck event subscription and lets the next attempt start without an orphan request', async () => {
  let ready!: () => void;
  const dispose = vi.fn();
  ipc.listen.mockReturnValueOnce(new Promise(resolve => { ready = () => resolve(dispose); }));
  const { result } = renderHook(() => useTranslationStream());
  let outcome: unknown;
  await act(async () => {
    void result.current.startTranslation(request).catch(error => { outcome = error; });
    await vi.advanceTimersByTimeAsync(120001);
  });
  expect(result.current.isTranslating).toBe(false);
  expect(outcome).toEqual(new Error('translation:errors.timeout'));
  expect(ipc.invoke).not.toHaveBeenCalled();
  await act(async () => {
    const retry = result.current.startTranslation(request);
    ready();
    await Promise.resolve();
    emit({ type: 'complete', translated_text: '重试' });
    await retry;
  });
  expect(dispose).toHaveBeenCalledOnce();
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
  expect(result.current.translatedText).toBe('重试');
});

it('keeps the bilingual pair and language direction after swapping, reopening and exporting', async () => {
  const save = vi.fn(async (_session: TranslationSession) => {});
  const session = { ...original, srcLang: 'en' };
  const ui = render(<TranslateWorkbench dstuMode={{ session, resourceId: session.id, onSessionSave: save }} />);
  await act(async () => { fireEvent.keyDown(screen.getByDisplayValue('Hello'), { key: 's', ctrlKey: true, shiftKey: true }); });
  const swapped = save.mock.lastCall![0];
  expect(swapped).toMatchObject({ sourceText: original.translatedText, translatedText: original.sourceText });
  ui.unmount();
  localStorage.clear();
  render(<TranslateWorkbench dstuMode={{ session: swapped, resourceId: swapped.id }} />);
  const { downloads, click } = captureMarkdown();
  try {
    fireEvent.click(screen.getByLabelText('translation:target_section.export'));
    expect(downloads[0]).toContain('## translation:languages.zh-CN\n\n已校对\n\n## translation:languages.en\n\nHello');
  } finally {
    click.mockRestore();
  }
});

it('pairs flashcards with the confirmed original after a failed replacement', async () => {
  const { source, translate } = mountWorkbench();
  fireEvent.change(source, { target: { value: 'Another document' } });
  await act(async () => { translate(); });
  await act(async () => { emit({ type: 'error', message: 'offline' }); });
  await act(async () => {
    fireEvent.click(screen.getByTestId('translation-save-flashcard-btn'));
    await vi.dynamicImportSettled();
  });
  expect(savedCards.mock.lastCall?.[0].cards[0]).toMatchObject({
    front: original.sourceText, back: original.translatedText,
  });
});
