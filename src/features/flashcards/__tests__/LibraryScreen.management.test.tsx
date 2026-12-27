import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnkiLibraryCard } from '@/types';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
const dictation = vi.hoisted(() => ({
  id: 'dictation', name: '易混词听写', is_built_in: false, is_active: true, note_type: 'Basic',
  fields: ['Front', 'Back', 'Notes', 'Tags', '例句', '读音'],
  front_template: '{{Front}} {{例句}}',
  back_template: '{{Back}} {{读音}} {{Notes}}',
  field_extraction_rules: { 例句: { is_required: true, description: '填入带空格的例句' } },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/data/ankiTemplates', () => ({
  templateManager: {
    subscribe: () => () => {},
    getDefaultTemplateId: () => null,
    getAllTemplates: () => [dictation],
  },
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/hooks/useAnkiTemplateLoader', () => ({
  useAnkiTemplateLoader: (id: string) => ({ template: id === dictation.id ? dictation : null, loading: false }),
}));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
  useIsMobile: () => false,
}));
vi.mock('react-i18next', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-i18next')>();
  const { default: i18n } = await import('i18next');
  const { default: flashcards } = await import('@/locales/zh-CN/flashcards.json');
  const { default: common } = await import('@/locales/zh-CN/common.json');
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { flashcards, common } } });
  const t = i18n.getFixedT('zh-CN', 'flashcards');
  return { ...original, useTranslation: () => ({ t, i18n }) };
});

import { LibraryScreen } from '../screens/LibraryScreen';
import { useFlashcardsLibraryStore as library } from '../store/libraryStore';
import { readLibraryViewState, requestLibraryCardFocus, resetLibraryViewState } from '../library/libraryViewState';

function card(id: string, deck = '数学::代数'): AnkiLibraryCard {
  return {
    id, task_id: 'task', front: '问题 ' + id, back: '答案 ' + id, tags: [], images: [],
    created_at: '', updated_at: '', enqueued: false, suspended: false, isDue: false,
    extra_fields: { _deck: deck },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function row(id: string) {
  return screen.getByTestId('schedule-state-' + id).closest('li')!;
}

function select(id: string, shiftKey = false) {
  fireEvent.click(within(row(id)).getByRole('checkbox'), { shiftKey });
}

function edit(id: string) {
  fireEvent.click(within(row(id)).getByRole('button', { name: '展开详情' }));
  fireEvent.click(within(row(id)).getByRole('button', { name: '编辑' }));
  return within(row(id)).getByLabelText('正面');
}

function chooseDeck(name: string) {
  fireEvent.click(screen.getByTestId('fc-lib-deck-select'));
  fireEvent.click(screen.getByTestId('fc-lib-deck-option-' + name));
}

function button(name: string) {
  return screen.getByRole('button', { name });
}

describe('LibraryScreen management with the real library store and card rows', () => {
  let cards: AnkiLibraryCard[];
  const remove = vi.fn<(id: string) => Promise<boolean>>();
  const save = vi.fn<(value: AnkiLibraryCard) => Promise<void>>();
  const list = vi.fn();
  const create = vi.fn();
  const enqueue = vi.fn();
  beforeEach(() => {
    resetLibraryViewState();
    library.getState().reset();
    cards = [card('a'), card('b'), card('c', '物理')];
    notify.mockReset();
    create.mockReset().mockResolvedValue({ savedIds: ['new'] });
    enqueue.mockReset().mockResolvedValue({ enqueued: 1 });
    remove.mockReset().mockImplementation(async id => {
      cards = cards.filter(item => item.id !== id);
      return true;
    });
    save.mockReset().mockImplementation(async value => {
      cards = cards.map(item => item.id === value.id ? { ...item, ...value } : item);
    });
    list.mockReset().mockImplementation(async ({ deck, page, pageSize, search }) => {
      const matches = cards.filter(item => {
        const path = item.extra_fields?._deck ?? '';
        return (deck == null || path === deck || path.startsWith(deck + '::'))
          && (!search || item.front.includes(search));
      });
      const decks = [...new Set(cards.map(item => item.extra_fields?._deck))].map(name => ({
        name, all: cards.filter(c => c.extra_fields?._deck === name).length, due: 0, new: 0, notEnqueued: 0,
      }));
      return { items: matches.slice((page - 1) * pageSize, page * pageSize), total: matches.length, decks };
    });
    invoke.mockReset().mockImplementation(async (command, args) => {
      if (command === 'list_anki_library_cards') return list(args.request);
      if (command === 'delete_anki_card') return remove(args.cardId);
      if (command === 'update_anki_card') return save(args.card);
      if (command === 'save_anki_cards') return create(args.request);
      if (command === 'fsrs_enqueue_cards') return enqueue(args.ankiCardIds);
      throw new Error('Unexpected command ' + command);
    });
  });
  afterEach(cleanup);

  it('cannot confirm deletion on old rows while a new deck is loading', async () => {
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    select('a');
    fireEvent.click(button('删除（1）'));
    const next = deferred<{ items: AnkiLibraryCard[]; total: number }>();
    list.mockReturnValueOnce(next.promise);
    chooseDeck('物理');
    const confirm = screen.queryByRole('button', { name: '再次点击确认删除 1 张' });
    if (confirm) fireEvent.click(confirm);
    fireEvent.keyDown(row('b'), { key: ' ' });
    expect(remove).not.toHaveBeenCalled();
    expect(row('b')).not.toHaveAttribute('data-selected');
    await act(async () => next.resolve({ items: [cards[2]], total: 1 }));
    expect(row('c')).not.toHaveAttribute('data-selected');
  });

  it('starts a new selection and closes the old move panel even when two views share IDs', async () => {
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    select('a');
    fireEvent.click(button('移至牌组'));
    const target = within(screen.getByTestId('fc-lib-move')).getByRole('combobox');
    fireEvent.change(target, { target: { value: '上次目标' } });
    chooseDeck('数学');
    await waitFor(() => expect(screen.queryByTestId('schedule-state-c')).toBeNull());
    expect(row('a')).not.toHaveAttribute('data-selected');
    select('b');
    expect(screen.queryByTestId('fc-lib-move')).toBeNull();
  });

  it('reports a negative delete acknowledgement and retries only remaining selected cards', async () => {
    remove.mockResolvedValueOnce(false);
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    select('a');
    select('b');
    fireEvent.click(button('删除（2）'));
    fireEvent.click(button('再次点击确认删除 2 张'));
    await waitFor(() => expect(screen.queryByTestId('schedule-state-b')).toBeNull());
    expect(screen.getByRole('alert')).toHaveTextContent('1 / 2');
    expect(row('a')).toHaveAttribute('data-selected', 'true');
    expect(row('c')).not.toHaveAttribute('data-selected');
    fireEvent.click(button('删除（1）'));
    fireEvent.click(button('再次点击确认删除 1 张'));
    await waitFor(() => expect(screen.queryByTestId('schedule-state-a')).toBeNull());
    expect(remove.mock.calls).toEqual([['a'], ['b'], ['a']]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps only failed move targets for retry and does not submit during IME conversion', async () => {
    save.mockRejectedValueOnce(new Error('只读'));
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    select('a');
    select('b');
    fireEvent.click(button('移至牌组'));
    const target = within(screen.getByTestId('fc-lib-move')).getByRole('combobox');
    fireEvent.change(target, { target: { value: '  物理::力学  ' } });
    fireEvent.keyDown(target, { key: 'Enter', keyCode: 229 });
    expect(save).not.toHaveBeenCalled();
    fireEvent.keyDown(target, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('只读');
    expect(notify).not.toHaveBeenCalled();
    expect(row('a')).toHaveAttribute('data-selected', 'true');
    expect(row('b')).not.toHaveAttribute('data-selected');
    expect(target).toHaveValue('  物理::力学  ');
    fireEvent.click(button('移动 1 张'));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('success', '已将 1 张卡移至「物理::力学」'));
    expect(save.mock.calls.map(([value]) => value.id)).toEqual(['a', 'b', 'a']);
    expect(cards.map(item => item.extra_fields?._deck)).toEqual(['物理::力学', '物理::力学', '物理']);
  });

  it('cannot run a row confirmation concurrently with a pending batch', async () => {
    const pending = deferred<boolean>();
    remove.mockReturnValueOnce(pending.promise);
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    fireEvent.click(within(row('b')).getByRole('button', { name: '删除' }));
    select('a');
    fireEvent.click(button('删除（1）'));
    fireEvent.click(button('再次点击确认删除 1 张'));
    const dialog = screen.queryByRole('alertdialog');
    if (dialog) fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    expect(remove.mock.calls).toEqual([['a']]);
    await act(async () => pending.resolve(true));
  });

  it('preserves untouched whitespace, tags and newer fields when saving an open editor after refresh', async () => {
    cards[0] = { ...cards[0], back: '  原答案  ', tags: ['a,b', 'tag；2'] };
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    const front = edit('a');
    fireEvent.change(front, { target: { value: '修正题面' } });
    cards[0] = { ...cards[0], back: '  新答案  ', tags: ['a,b', 'tag；2', '更新'] };
    await act(async () => { await library.getState().refresh(); });
    fireEvent.click(button('保存'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(cards[0]).toMatchObject({ front: '修正题面', back: '  新答案  ', tags: ['a,b', 'tag；2', '更新'] });
  });

  it('keeps an in-flight edit through an immediate return and failed save, then retries and reopens', async () => {
    const write = deferred<void>();
    save.mockReturnValueOnce(write.promise);
    const view = render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    fireEvent.change(edit('a'), { target: { value: '未保存内容' } });
    fireEvent.click(button('保存'));
    view.unmount();
    const returned = render(<LibraryScreen />);
    await act(async () => write.reject(new Error('断网')));
    expect(await screen.findByRole('alert')).toHaveTextContent('断网');
    expect(screen.getByLabelText('正面')).toHaveValue('未保存内容');
    fireEvent.click(button('保存'));
    await waitFor(() => expect(screen.queryByLabelText('正面')).toBeNull());
    returned.unmount();
    render(<LibraryScreen />);
    await waitFor(() => expect(row('a')).toHaveTextContent('未保存内容'));
    expect(screen.queryByLabelText('正面')).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('keeps distinct drafts across collapse and refresh, requiring review of a conflicting field', async () => {
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    fireEvent.change(edit('a'), { target: { value: '本地甲' } });
    fireEvent.change(edit('b'), { target: { value: '本地乙' } });
    fireEvent.click(within(row('a')).getByRole('button', { name: '展开详情' }));
    cards[0] = { ...cards[0], front: '外部甲' };
    await act(async () => { await library.getState().refresh(); });
    expect(within(row('a')).getByLabelText('正面')).toHaveValue('本地甲');
    expect(screen.getByRole('alert')).toHaveTextContent('外部甲');
    expect(button('保存')).toBeDisabled();
    fireEvent.click(button('确定'));
    fireEvent.click(button('保存'));
    await waitFor(() => expect(library.getState().editDrafts.has('a')).toBe(false));
    expect(cards[0].front).toBe('本地甲');
    fireEvent.click(within(row('b')).getByRole('button', { name: '展开详情' }));
    expect(within(row('b')).getByLabelText('正面')).toHaveValue('本地乙');
    fireEvent.click(button('取消'));
    expect(cards[1].front).toBe('问题 b');
    expect(library.getState().editDrafts.size).toBe(0);
  });

  it('preserves the last scroll offset when a detached viewport reports zero', async () => {
    const { container, unmount } = render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    const viewport = container.querySelector<HTMLElement>(
      '.wb-fc-list [data-overlayscrollbars-viewport], .wb-fc-list .scroll-area--native',
    )!;
    Object.defineProperty(viewport, 'scrollTop', {
      configurable: true,
      get: () => viewport.isConnected ? 436 : 0,
    });
    fireEvent.scroll(viewport);
    expect(readLibraryViewState()?.scrollTop).toBe(436);
    unmount();
    expect(viewport.scrollTop).toBe(0);
    expect(readLibraryViewState()?.scrollTop).toBe(436);
  });

  it('windows rich rows across queues without dropping keyboard navigation or page selection', async () => {
    const callbacks = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(element: Element) { callbacks.set(element, this.callback); }
      unobserve(element: Element) { callbacks.delete(element); }
      disconnect() {}
    });
    const intersect = (target: Element, isIntersecting: boolean) => {
      const callback = callbacks.get(target);
      if (!callback) throw new Error('Expected an observed card');
      act(() => callback([{
        target, isIntersecting, boundingClientRect: { height: 137 },
      } as IntersectionObserverEntry], {} as IntersectionObserver));
    };
    try {
      cards = Array.from({ length: 100 }, (_, index) => card(String(index)));
      cards[99] = { ...cards[99], enqueued: true, stateId: 'state-99', front: '题目 $x^2$' };
      library.setState({ pageSize: 100 });
      const { container, unmount } = render(<LibraryScreen />);
      await screen.findByTestId('schedule-state-0');
      const rows = container.querySelectorAll<HTMLLIElement>('.fc-lib-row');
      expect(rows).toHaveLength(100);
      const last = rows[99];
      expect(last.querySelector('.katex')).toBeNull();
      expect(last).toHaveTextContent('题目');
      expect(last).not.toHaveTextContent('$x^2$');
      expect(new Set(Array.from(rows, (item) => callbacks.get(item))).size).toBe(1);

      intersect(last, true);
      expect(row('99').querySelector('.katex')).not.toBeNull();
      intersect(last, false);
      expect(last).toHaveStyle({ height: '137px' });
      expect(last.querySelector('.katex')).toBeNull();

      select('0');
      act(() => rows[98].focus());
      fireEvent.keyDown(rows[98], { key: 'ArrowDown' });
      expect(last).toHaveFocus();
      expect(last.querySelector('.katex')).not.toBeNull();
      fireEvent.keyDown(last, { key: ' ', shiftKey: true });
      expect(container.querySelectorAll('.fc-lib-row[data-selected]')).toHaveLength(100);
      fireEvent.keyDown(last, { key: 'Enter' });
      act(() => rows[0].focus());
      expect(last).toHaveAttribute('data-expanded', 'true');
      expect(last.querySelector('.fc-lib-expand-body')).not.toBeNull();
      unmount();
      expect(Array.from(rows).some((item) => callbacks.has(item))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps visual Shift order and resets across pages without IntersectionObserver', async ({ onTestFinished }) => {
    vi.stubGlobal('IntersectionObserver', undefined);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    cards = Array.from({ length: 21 }, (_, index) => card(String(index)));
    cards[1] = { ...cards[1], enqueued: true, stateId: 'state-1' };
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-19');
    select('0');
    fireEvent.keyDown(row('3'), { key: ' ', shiftKey: true });
    expect(row('1')).not.toHaveAttribute('data-selected');
    expect(row('2')).toHaveAttribute('data-selected', 'true');
    expect(screen.getByRole('checkbox', { name: '全选本页' })).toHaveAttribute('aria-checked', 'mixed');
    fireEvent.click(button('下一页'));
    await screen.findByTestId('schedule-state-20');
    select('20', true);
    fireEvent.click(button('删除（1）'));
    fireEvent.click(button('再次点击确认删除 1 张'));
    await screen.findByTestId('schedule-state-19');
    expect(library.getState().page).toBe(1);
    expect(remove.mock.calls).toEqual([['20']]);
    expect(document.querySelector('[data-selected="true"].fc-lib-row')).toBeNull();
  });

  it('keeps drafts by template and starts the next card with an empty set of fields in the same deck', async () => {
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    fireEvent.click(button('新建卡片'));
    const choose = async (name: string) => {
      fireEvent.click(screen.getByTestId('fc-lib-create-template'));
      fireEvent.click(await screen.findByText(name));
    };
    await choose('易混词听写');
    fireEvent.change(screen.getByTestId('fc-lib-create-front'), { target: { value: '文具' } });
    fireEvent.change(screen.getByTestId('fc-lib-create-back'), { target: { value: 'stationery' } });
    fireEvent.change(screen.getByTestId('fc-lib-create-deck'), { target: { value: '听写' } });
    expect(screen.getByTestId('fc-lib-create-save')).toBeDisabled();
    expect(screen.queryByLabelText('Tags')).toBeNull();
    fireEvent.change(screen.getByLabelText('例句'), { target: { value: 'Buy some ___.' } });
    fireEvent.change(screen.getByLabelText('读音'), { target: { value: '重读首音节' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: '名词' } });
    await choose('标准模板');
    expect(screen.queryByLabelText('读音')).toBeNull();
    await choose('易混词听写');
    expect(screen.getByLabelText('例句')).toHaveValue('Buy some ___.');
    fireEvent.click(screen.getByTestId('fc-lib-create-another'));
    await waitFor(() => expect(screen.getByLabelText('例句')).toHaveValue(''));
    expect(create.mock.calls[0][0].cards[0]).toMatchObject({
      template_id: 'dictation',
      fields: { Front: '文具', Back: 'stationery', Notes: '名词', 例句: 'Buy some ___.', 读音: '重读首音节', _deck: '听写' },
    });
    expect(screen.getByTestId('fc-lib-create-deck')).toHaveValue('听写');
    expect(screen.getByTestId('fc-lib-create-front')).toHaveFocus();
    expect(screen.getByTestId('fc-lib-create-back')).toHaveValue('');
    expect(screen.getByLabelText('Notes')).toHaveValue('');
    fireEvent.change(screen.getByTestId('fc-lib-create-front'), { target: { value: '静止的' } });
    fireEvent.change(screen.getByTestId('fc-lib-create-back'), { target: { value: 'stationary' } });
    fireEvent.change(screen.getByLabelText('例句'), { target: { value: 'A ___ bike.' } });
    fireEvent.click(screen.getByTestId('fc-lib-create-save'));
    await waitFor(() => expect(screen.queryByTestId('fc-lib-composer')).toBeNull());
    expect(create.mock.calls[1][0].cards[0].fields).toEqual({
      Front: '静止的', Back: 'stationary', 例句: 'A ___ bike.', _deck: '听写', _source_origin: 'manual',
    });
  });

  it('edits only a named template field, preserving latest values and resolving per-field conflicts', async () => {
    cards[0] = { ...cards[0], template_id: 'dictation', extra_fields: {
      _deck: '英语', _note_key: 'keep', 例句: 'Buy some ___.', Notes: '名词', 读音: '初稿',
    } };
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    edit('a');
    expect(screen.queryByRole('button', { name: /插入挖空/ })).toBeNull();
    expect(screen.getByLabelText('例句')).toHaveValue('Buy some ___.');
    fireEvent.change(screen.getByLabelText('读音'), { target: { value: '修正' } });
    cards[0] = { ...cards[0], extra_fields: { ...cards[0].extra_fields, 读音: '另一窗口', Notes: '新说明' } };
    await act(async () => { await library.getState().refresh(); });
    expect(screen.getByRole('alert')).toHaveTextContent('另一窗口');
    expect(button('保存')).toBeDisabled();
    fireEvent.click(button('确定'));
    fireEvent.click(button('保存'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(cards[0].extra_fields).toMatchObject({
      _deck: '英语', _note_key: 'keep', 例句: 'Buy some ___.', Notes: '新说明', 读音: '修正',
    });
    expect(cards[0].fields).toEqual(cards[0].extra_fields);
  });

  it('starts a fresh composer in the current deck and locks the submitted draft during the write', async () => {
    const result = deferred<{ savedIds: string[] }>();
    create.mockReturnValueOnce(result.promise);
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    chooseDeck('数学');
    await waitFor(() => expect(screen.queryByTestId('schedule-state-c')).toBeNull());
    fireEvent.click(button('新建卡片'));
    expect(screen.getByTestId('fc-lib-create-deck')).toHaveValue('数学');
    const front = screen.getByTestId('fc-lib-create-front');
    fireEvent.change(front, { target: { value: 'x' } });
    fireEvent.change(screen.getByTestId('fc-lib-create-back'), { target: { value: 'y' } });
    fireEvent.click(screen.getByTestId('fc-lib-create-save'));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(front).toBeDisabled();
    await act(async () => result.resolve({ savedIds: ['new'] }));
    chooseDeck('物理');
    await screen.findByTestId('schedule-state-c');
    fireEvent.click(button('新建卡片'));
    expect(screen.getByTestId('fc-lib-create-deck')).toHaveValue('物理');
  });

  it('does not report success for a partial cloze save and still queues all persisted siblings', async () => {
    create.mockResolvedValue({
      savedIds: ['s1'],
      cardIdMappings: [{ inputIndex: 0, persistedId: 's1' }, { inputIndex: 1, persistedId: 's2' }],
      failed: [{ id: 's3', error: '写入失败' }],
    });
    enqueue.mockRejectedValueOnce(new Error('队列出错'));
    await library.getState().createCard({ front: '{{c1::甲}} {{c2::乙}} {{c3::丙}}', back: '' });
    expect(enqueue.mock.calls).toEqual([[['s1']], [['s2']]]);
    expect(library.getState().actionError).toContain('写入失败');
    expect(library.getState().actionError).toContain('队列出错');
  });

  it('does not let a late batch issue more writes or unlock the next session', async () => {
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    remove.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    library.setState({ items: cards });
    const old = library.getState().bulkDelete(['a', 'b']);
    library.getState().reset();
    library.setState({ items: [cards[2]] });
    const next = library.getState().bulkDelete(['c']);
    first.resolve(true);
    expect(await old).toBe(false);
    expect(library.getState().bulkBusy).toBe(true);
    expect(list).not.toHaveBeenCalled();
    second.resolve(true);
    expect(await next).toBe(true);
    expect(remove.mock.calls).toEqual([['a'], ['c']]);
  });

  it('clears an unsubmitted search draft with the active deck, even if the stored query was empty', async () => {
    library.setState({ deckFilter: '已删除' });
    render(<LibraryScreen />);
    await screen.findByText('没有符合当前搜索或筛选的卡片');
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: '未提交' } });
    fireEvent.click(button('清除筛选'));
    await screen.findByTestId('schedule-state-a');
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(library.getState().query).toBe('');
  });

  it('honours only the latest search when a prior deck request finishes late', async () => {
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    const pending = deferred<{ items: AnkiLibraryCard[]; total: number }>();
    list.mockReturnValueOnce(pending.promise);
    chooseDeck('数学');
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: '问题 b' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByTestId('schedule-state-a')).toBeNull());
    await act(async () => pending.resolve({ items: [cards[0]], total: 1 }));
    expect(row('b')).toBeInTheDocument();
    expect(screen.queryByTestId('schedule-state-a')).toBeNull();
    expect(search).toHaveValue('问题 b');
  });

  it('waits for the requested deck before consuming focus, including a failed first load and retry', async () => {
    library.setState({ items: [cards[0]], loaded: true, total: 1, deckFilter: '物理', query: '问题 c' });
    requestLibraryCardFocus({ cardId: 'c', query: '问题 c', deckFilter: '物理' });
    list.mockRejectedValueOnce(new Error('连接中断'));
    render(<LibraryScreen />);
    expect(await screen.findByRole('alert')).toHaveTextContent('连接中断');
    fireEvent.click(button('重试'));
    await screen.findByTestId('schedule-state-c');
    expect(row('c')).toHaveAttribute('data-expanded', 'true');
    expect(row('c')).toHaveFocus();
  });

  it('names the selected row for assistive technology and lets Escape cancel without deleting', async () => {
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    const first = row('a');
    expect(within(first).getByRole('checkbox')).toHaveAccessibleDescription('问题 a');
    first.focus();
    fireEvent.keyDown(first, { key: 'Delete' });
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(first).toHaveFocus();
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps newer card content received while a previous move in the same batch is pending', async () => {
    const first = deferred<void>();
    save.mockReturnValueOnce(first.promise);
    library.setState({ items: cards });
    const moving = library.getState().bulkMove(['a', 'b'], '物理');
    cards = [cards[0], { ...cards[1], back: '新的解答', tags: ['新的标签'] }, cards[2]];
    await library.getState().refresh();
    first.resolve();
    expect(await moving).toBe(true);
    expect(cards[1]).toMatchObject({ back: '新的解答', tags: ['新的标签'], extra_fields: { _deck: '物理' } });
    expect(save.mock.calls.map(([value]) => value.id)).toEqual(['a', 'b']);
  });

  it('does not reuse an earlier default deck after closing an empty composer', async () => {
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    chooseDeck('数学');
    await waitFor(() => expect(screen.queryByTestId('schedule-state-c')).toBeNull());
    fireEvent.click(button('新建卡片'));
    fireEvent.keyDown(screen.getByTestId('fc-lib-create-front'), { key: 'Escape' });
    chooseDeck('物理');
    await screen.findByTestId('schedule-state-c');
    fireEvent.click(button('新建卡片'));
    expect(screen.getByTestId('fc-lib-create-deck')).toHaveValue('物理');
  });

  it('keeps an explicitly blank deck when reopening a cloze draft under a named filter', async () => {
    render(<LibraryScreen />);
    await screen.findByTestId('schedule-state-a');
    chooseDeck('数学');
    await waitFor(() => expect(screen.queryByTestId('schedule-state-c')).toBeNull());
    fireEvent.click(button('新建卡片'));
    fireEvent.click(screen.getByTestId('fc-lib-create-mode-cloze'));
    const front = screen.getByTestId('fc-lib-create-front');
    fireEvent.change(front, { target: { value: '{{c1::待填}}' } });
    fireEvent.change(screen.getByTestId('fc-lib-create-deck'), { target: { value: '' } });
    fireEvent.keyDown(front, { key: 'Escape' });
    fireEvent.click(button('新建卡片'));
    expect(screen.getByTestId('fc-lib-create-deck')).toHaveValue('');
    fireEvent.click(screen.getByTestId('fc-lib-create-save'));
    await waitFor(() => expect(screen.queryByTestId('fc-lib-composer')).toBeNull());
    expect(create.mock.calls[0][0].options.deck_name).toBe('');
  });
});
