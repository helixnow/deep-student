import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';

const { search, getContent } = vi.hoisted(() => ({
  search: vi.fn(),
  getContent: vi.fn(),
}));

vi.mock('@/dstu', () => ({
  dstu: { search, getContent },
}));

import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import { NotesSearchOverlay, stripNotesSearchSnippet } from '../NotesSearchOverlay';

function node(overrides: Partial<DstuNode> = {}): DstuNode {
  return {
    id: 'note_1',
    sourceId: 'note_1',
    path: '/course/note_1',
    name: 'Algebra',
    type: 'note',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('NotesSearchOverlay', () => {
  beforeEach(() => {
    search.mockReset();
    getContent.mockReset();
  });

  it('loads one note only when requested and opens a specific literal hit via keyboard', async () => {
    const hit = node({ metadata: { snippet: 'first <b>a.b</b>' } });
    search.mockResolvedValue({ ok: true, value: [hit] });
    getContent.mockResolvedValue({ ok: true, value: 'first a.b\nnot aab\nsecond **A.B** here' });
    const open = vi.fn();
    render(<NotesSearchOverlay open resources={[hit]} onClose={vi.fn()} onOpenResource={open}
      initialMode="full-text" initialQuery="a.b" searchDebounceMs={0} />);
    const toggle = await screen.findByRole('button', { name: 'Show matches in this note' });
    expect(getContent).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown', altKey: true });
    expect(toggle).toHaveFocus();
    const second = await screen.findByRole('button', { name: /second.*A\.B.*here/ });
    expect(getContent).toHaveBeenCalledWith(hit.path);
    expect(getContent).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(toggle, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(second).toHaveFocus();
    fireEvent.click(second);
    expect(open).toHaveBeenCalledWith(hit, { mode: 'full-text', query: 'a.b',
      match: { index: 1, rendered: true, before: 'second ', after: ' here' } });
  });

  it('drops late preview responses after changing query and leaves ordinary opening available on error', async () => {
    const hit = node();
    search.mockResolvedValue({ ok: true, value: [hit] });
    let reply!: (value: unknown) => void;
    getContent.mockReturnValueOnce(new Promise(resolve => { reply = resolve; }))
      .mockResolvedValueOnce({ ok: false, error: 'offline' });
    const open = vi.fn();
    render(<NotesSearchOverlay open resources={[hit]} onClose={vi.fn()} onOpenResource={open}
      initialMode="full-text" initialQuery="late" searchDebounceMs={0} />);
    const toggle = () => screen.findByRole('button', { name: 'Show matches in this note' });
    fireEvent.click(await toggle());
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'new' } });
    fireEvent.click(await toggle());
    expect(await screen.findByText(/Preview unavailable/)).toBeVisible();
    await act(async () => { reply({ ok: true, value: 'late arrival' }); });
    expect(screen.queryByText(/arrival/)).toBeNull();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    expect(await toggle()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('option'));
    expect(open).toHaveBeenCalledWith(hit, { mode: 'full-text', query: 'new' });
  });

  it('paginates occurrences without fetching the note again and collapses before Android back closes search', async () => {
    const hit = node();
    search.mockResolvedValue({ ok: true, value: [hit] });
    getContent.mockResolvedValue({ ok: true, value: Array.from({ length: 7 }, (_, i) => `line${i + 1} cat`).join('\n') });
    const onClose = vi.fn();
    render(<NotesSearchOverlay open resources={[hit]} onClose={onClose} onOpenResource={vi.fn()}
      initialMode="full-text" initialQuery="cat" searchDebounceMs={0} />);
    const region = screen.getByRole('region', { name: 'Search notes' });
    Object.defineProperty(region, 'getClientRects', { value: () => [{ width: 360, height: 420 }] });
    const toggle = await screen.findByRole('button', { name: 'Show matches in this note' });
    fireEvent.click(toggle);
    const more = await screen.findByRole('button', { name: 'Load more results' });
    expect(screen.queryByText(/line7/)).toBeNull();
    fireEvent.click(more);
    expect(screen.getByText(/line7/)).toBeVisible();
    expect(getContent).toHaveBeenCalledTimes(1);
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(onClose).not.toHaveBeenCalled();
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('appends unique body hits without moving a keyboard-selected title', async () => {
    const a = node({ name: 'Algebra A' });
    const b = node({ id: 'note_2', path: '/course/note_2', name: 'Algebra B' });
    const c = node({ id: 'note_3', path: '/course/note_3', name: 'Geometry' });
    const open = vi.fn();
    let reply!: (value: unknown) => void;
    search.mockReturnValue(new Promise(resolve => { reply = resolve; }));
    render(<NotesSearchOverlay open resources={[a, b, c]} initialQuery="Algebra"
      onOpenResource={open} onClose={vi.fn()} searchDebounceMs={0} />);
    const input = screen.getByRole('combobox');
    const titles = screen.getAllByRole('option');
    expect(titles).toHaveLength(2);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    await act(async () => reply({ ok: true, value: [b, c, a, c] }));
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(screen.getAllByRole('option')[2]).toHaveTextContent('Geometry');
    expect(titles[1]).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', titles[1].id);
    expect(getContent).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    expect(open).toHaveBeenCalledWith(b, { mode: 'quick-open', query: 'Algebra', newTab: true });
  });

  it('does not open a different resource if a workspace refresh removes the first hit', async () => {
    const a = node({ name: 'Algebra A' });
    const b = node({ id: 'note_2', path: '/course/note_2', name: 'Algebra B' });
    const open = vi.fn();
    search.mockResolvedValue({ ok: true, value: [] });
    const overlay = (resources: DstuNode[]) => (
      <NotesSearchOverlay open resources={resources} initialQuery="Algebra"
        onOpenResource={open} onClose={vi.fn()} searchDebounceMs={0} />
    );
    const { rerender } = render(overlay([a, b]));
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
    rerender(overlay([b]));
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(open).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(open).toHaveBeenCalledWith(b, { mode: 'quick-open', query: 'Algebra' });
  });

  it('opens a specific occurrence even when the same note also matches by title', async () => {
    const match = node();
    search.mockResolvedValue({ ok: true, value: [match] });
    getContent.mockResolvedValue({ ok: true, value: 'First Algebra\nSecond Algebra!' });
    const open = vi.fn();
    render(<NotesSearchOverlay open resources={[match]} initialQuery="Algebra"
      onOpenResource={open} onClose={vi.fn()} searchDebounceMs={0} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show matches in this note' }));
    fireEvent.click(await screen.findByRole('button', { name: /Second.*Algebra/ }), { ctrlKey: true });
    expect(open).toHaveBeenCalledWith(match, { mode: 'full-text', query: 'Algebra', newTab: true,
      match: { index: 1, rendered: true, before: 'Second ', after: '!' } });
  });

  it('retains a selected body hit when loading more titles inserts rows above it', async () => {
    const a = node({ name: 'Algebra A' });
    const b = node({ id: 'note_2', path: '/course/note_2', name: 'Algebra B' });
    const c = node({ id: 'note_3', path: '/course/note_3', name: 'Geometry' });
    const open = vi.fn();
    search.mockResolvedValue({ ok: true, value: [a, b, c] });
    render(<NotesSearchOverlay open resources={[a, b, c]} initialQuery="Algebra" maxResults={1}
      onOpenResource={open} onClose={vi.fn()} searchDebounceMs={0} />);
    const body = await screen.findByRole('option', { name: /Geometry/ });
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
    expect(body).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Load more results/ }));
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(screen.getByRole('option', { name: /Geometry/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('option', { name: /Geometry/ }), { ctrlKey: true });
    expect(open).toHaveBeenCalledWith(c, { mode: 'full-text', query: 'Algebra', newTab: true });
  });

  it('keeps titles usable on index failure and discards late hits even on Enter', async () => {
    const title = node();
    const open = vi.fn();
    let reply!: (value: unknown) => void;
    search.mockReturnValueOnce(new Promise(resolve => { reply = resolve; }))
      .mockResolvedValueOnce({ ok: false, error: 'offline' })
      .mockReturnValueOnce(new Promise(() => {}));
    render(<NotesSearchOverlay open resources={[title]} initialQuery="old"
      onOpenResource={open} onClose={vi.fn()} searchDebounceMs={0} />);
    const input = screen.getByRole('combobox');
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: 'Algebra' } });
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByRole('option')).toHaveTextContent('Algebra');
    fireEvent.change(input, { target: { value: 'new' } });
    await act(async () => reply({ ok: true, value: [title] }));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByRole('option')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'Algebra' } });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(open).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(open).toHaveBeenCalledWith(title, { mode: 'quick-open', query: 'Algebra' });
  });

  it('quick-opens passed workspace resources before the delayed DSTU search starts', async () => {
    const algebra = node();
    const geometry = node({
      id: 'mindmap_2',
      sourceId: 'mindmap_2',
      path: '/course/mindmap_2',
      name: 'Geometry map',
      type: 'mindmap',
    });
    const attachment = node({
      id: 'file_3',
      sourceId: 'file_3',
      path: '/course/file_3',
      name: 'Geometry handout',
      type: 'file',
    });
    const onOpenResource = vi.fn();
    const onClose = vi.fn();

    render(
      <NotesSearchOverlay
        open
        resources={[algebra, geometry, attachment]}
        onOpenResource={onOpenResource}
        onClose={onClose}
      />,
    );

    const input = screen.getByRole('combobox', { name: 'Search notes' });
    fireEvent.change(input, { target: { value: 'geometry' } });

    expect(screen.getByRole('option', { name: /Geometry map/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Geometry handout/ })).toBeNull();
    expect(search).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('option', { name: /Geometry map/ }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(geometry, {
      mode: 'quick-open',
      query: 'geometry',
    }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('falls back to content, then opens the match as a find target without a second click', async () => {
    const hit = node({ metadata: { snippet: 'ATP and <b>NADPH</b>' } });
    search.mockResolvedValue({ ok: true, value: [hit] });
    const open = vi.fn();
    render(<NotesSearchOverlay open resources={[hit]} onClose={vi.fn()} onOpenResource={open} searchDebounceMs={0} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'nadph' } });
    expect(await screen.findByText('Content matches')).toBeInTheDocument();
    expect(screen.getByText('NADPH').tagName).toBe('MARK');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(open).toHaveBeenCalledWith(hit, { mode: 'full-text', query: 'nadph' });
    fireEvent.click(screen.getByRole('button', { name: 'Search content' }));
    expect(input).toHaveFocus();
  });

  it('leads an empty quick-open query with the recently opened group', () => {
    const algebra = node({ updatedAt: 10 });
    const biology = node({
      id: 'note_2',
      sourceId: 'note_2',
      path: '/science/note_2',
      name: 'Biology',
      updatedAt: 20,
    });
    const chemistry = node({
      id: 'note_3',
      sourceId: 'note_3',
      path: '/science/note_3',
      name: 'Chemistry',
      updatedAt: 30,
    });

    render(
      <NotesSearchOverlay
        open
        resources={[algebra, biology, chemistry]}
        recentResources={[biology]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const options = screen.getAllByRole('option');
    // 最近打开的 Biology 置顶，其余按更新时间排序且不重复出现
    expect(options[0]).toHaveTextContent('Biology');
    expect(options).toHaveLength(3);
    expect(screen.getByText('Recently opened')).toBeInTheDocument();
    expect(screen.getByText('All files')).toBeInTheDocument();

    // 输入查询后回到纯相关性排序，分组标题消失
    fireEvent.change(screen.getByRole('combobox', { name: 'Search notes' }), {
      target: { value: 'chem' },
    });
    expect(screen.queryByText('Recently opened')).toBeNull();
    // 命中词高亮用 <mark> 拆分标题，jsdom 的可访问名计算会在元素边界补空格
    //（"Chem istry"），因此按前缀匹配而非完整单词
    expect(screen.getByRole('option', { name: /Chem/ })).toBeInTheDocument();
  });

  it('searches full text through DSTU, renders a safe snippet, and filters unsupported results', async () => {
    const matchedNote = node({
      name: 'Quadratic equations',
      metadata: { snippet: 'Solve <b>quadratic</b> equations with the formula.' },
    });
    const matchedMindMap = node({
      id: 'mindmap_2',
      sourceId: 'mindmap_2',
      type: 'mindmap',
      name: 'Quadratic map',
    });
    const unsupportedFile = node({
      id: 'file_3',
      sourceId: 'file_3',
      type: 'file',
      name: 'Quadratic worksheet',
    });
    search.mockResolvedValue({ ok: true, value: [matchedNote, matchedMindMap, unsupportedFile] });
    const onOpenResource = vi.fn();
    const onClose = vi.fn();

    render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        initialQuery="quadratic"
        searchDebounceMs={0}
        resources={[]}
        onOpenResource={onOpenResource}
        onClose={onClose}
      />,
    );

    await waitFor(() => expect(search).toHaveBeenCalledWith('quadratic', expect.objectContaining({
      types: ['note', 'mindmap'],
    })));
    expect(await screen.findByRole('option', { name: /Quadratic equations/ })).toBeInTheDocument();
    expect(screen.getByText((_, node) => (
      node?.classList.contains('notes-search-overlay-result-snippet')
      && node.textContent === 'Solve quadratic equations with the formula.'
    ))).toBeInTheDocument();
    expect(document.querySelectorAll('mark.nso-hl').length).toBeGreaterThan(0);
    expect(screen.queryByRole('option', { name: /Quadratic worksheet/ })).toBeNull();

    fireEvent.click(screen.getByRole('option', { name: /Quadratic equations/ }));
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(matchedNote, {
      mode: 'full-text',
      query: 'quadratic',
    }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps focus on the combobox while arrow keys navigate options, Enter opens, and Escape closes', async () => {
    const algebra = node({ name: 'Algebra' });
    const biology = node({
      id: 'note_2',
      sourceId: 'note_2',
      path: '/science/note_2',
      name: 'Biology',
    });
    const onOpenResource = vi.fn();
    const onClose = vi.fn();

    render(
      <NotesSearchOverlay
        open
        resources={[algebra, biology]}
        onOpenResource={onOpenResource}
        onClose={onClose}
      />,
    );

    const input = screen.getByRole('combobox', { name: 'Search notes' });
    await waitFor(() => expect(input).toHaveFocus());
    const initialActive = input.getAttribute('aria-activedescendant');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveFocus();
    expect(input.getAttribute('aria-activedescendant')).not.toBe(initialActive);
    expect(screen.getByRole('option', { name: /Biology/ })).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onOpenResource).toHaveBeenCalledWith(biology, {
      mode: 'quick-open',
      query: '',
    }));

    fireEvent.keyDown(screen.getByRole('region', { name: 'Search notes' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it.each([
    { isComposing: true },
    { isComposing: false, keyCode: 229 },
  ])('leaves candidate keys to the IME (%j)', (composition) => {
    const onOpenResource = vi.fn();
    const onClose = vi.fn();
    const onModeChange = vi.fn();
    render(
      <NotesSearchOverlay
        open
        resources={[node(), node({ id: 'note_2', name: 'Biology' })]}
        onOpenResource={onOpenResource}
        onClose={onClose}
        onModeChange={onModeChange}
      />,
    );
    const input = screen.getByRole('combobox', { name: 'Search notes' });
    const initialActive = input.getAttribute('aria-activedescendant');
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Tab']) {
      expect(fireEvent.keyDown(input, { key, ctrlKey: key === 'Tab', ...composition })).toBe(true);
      expect(input.getAttribute('aria-activedescendant')).toBe(initialActive);
    }
    expect(onOpenResource).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onModeChange).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).not.toBe(initialActive);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not let a slower full-text request replace a newer query result', async () => {
    const resolvers = new Map<string, (value: { ok: true; value: DstuNode[] }) => void>();
    search.mockImplementation((query: string) => new Promise((resolve) => {
      resolvers.set(query, resolve as (value: { ok: true; value: DstuNode[] }) => void);
    }));

    render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        initialQuery="first"
        searchDebounceMs={0}
        resources={[]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(search).toHaveBeenCalledWith('first', expect.any(Object)));
    const input = screen.getByRole('combobox', { name: 'Search notes' });
    fireEvent.change(input, { target: { value: 'second' } });
    await waitFor(() => expect(search).toHaveBeenCalledWith('second', expect.any(Object)));

    await act(async () => {
      resolvers.get('second')?.({ ok: true, value: [node({ name: 'Second result' })] });
    });
    expect(await screen.findByRole('option', { name: /Second result/ })).toBeInTheDocument();

    await act(async () => {
      resolvers.get('first')?.({ ok: true, value: [node({ name: 'First result' })] });
    });
    expect(screen.queryByRole('option', { name: /First result/ })).toBeNull();
    expect(screen.getByRole('option', { name: /Second result/ })).toBeInTheDocument();
  });

  it('does not leave old full-text results actionable while a new query is pending', async () => {
    let resolveSecond: ((value: { ok: true; value: DstuNode[] }) => void) | undefined;
    search.mockImplementation((query: string) => {
      if (query === 'first') return Promise.resolve({ ok: true, value: [node({ name: 'First result' })] });
      return new Promise((resolve) => {
        resolveSecond = resolve as (value: { ok: true; value: DstuNode[] }) => void;
      });
    });
    const onOpenResource = vi.fn();

    render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        initialQuery="first"
        searchDebounceMs={0}
        resources={[]}
        onOpenResource={onOpenResource}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByRole('option', { name: /First result/ })).toBeInTheDocument();
    const input = screen.getByRole('combobox', { name: 'Search notes' });
    fireEvent.change(input, { target: { value: 'second' } });
    await waitFor(() => expect(search).toHaveBeenCalledWith('second', expect.any(Object)));
    expect(screen.queryByRole('option', { name: /First result/ })).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpenResource).not.toHaveBeenCalled();

    await act(async () => {
      resolveSecond?.({ ok: true, value: [node({ name: 'Second result' })] });
    });
    expect(await screen.findByRole('option', { name: /Second result/ })).toBeInTheDocument();
  });

  it('clears a full-text error when switching back to quick open', async () => {
    search.mockResolvedValue({ ok: false, error: new Error('offline') });
    render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        initialQuery="term"
        searchDebounceMs={0}
        resources={[node({ name: 'Term quick result' })]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    fireEvent.click(screen.getByRole('button', { name: 'Quick open' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('option', { name: /Term quick result/ })).toBeInTheDocument();
  });

  it('strips FTS markup before snippets are exposed as text', () => {
    expect(stripNotesSearchSnippet('  <b>term</b>\n  x < y > z <em>context</em>  '))
      .toBe('term x < y > z <em>context</em>');
    expect(stripNotesSearchSnippet(null)).toBeNull();
  });

  it('parses tag: filters in full-text mode and strips them from the DSTU query', async () => {
    const kept = node({
      name: 'Tagged note',
      metadata: { tags: ['math'], snippet: 'body with formula' },
    });
    const dropped = node({
      id: 'note_2',
      sourceId: 'note_2',
      name: 'Other note',
      metadata: { tags: ['physics'], snippet: 'body with formula' },
    });
    search.mockResolvedValue({ ok: true, value: [kept, dropped] });

    render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        initialQuery="formula tag:math"
        searchDebounceMs={0}
        resources={[]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(search).toHaveBeenCalledWith(
      'formula',
      expect.objectContaining({ tags: ['math'] }),
    ));
    expect(await screen.findByRole('option', { name: /Tagged note/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Other note/ })).toBeNull();
    expect(screen.getByText('math')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /移除标签 math/ }));
    expect(screen.getByRole('combobox')).toHaveValue('formula');
  });

  it('pages quick-open results past the visible cap with the load-more button', () => {
    const many = Array.from({ length: 5 }, (_, index) => node({
      id: `note_${index}`,
      sourceId: `note_${index}`,
      path: `/course/note_${index}`,
      name: `Algebra ${index}`,
    }));

    render(
      <NotesSearchOverlay
        open
        maxResults={3}
        resources={many}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getAllByRole('option')).toHaveLength(3);
    // 页脚以「N+」标注还有未展示的匹配
    expect(screen.getByText('3+ 条结果')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load more results' }));
    expect(screen.getAllByRole('option')).toHaveLength(5);
    expect(screen.queryByRole('button', { name: 'Load more results' })).toBeNull();
    expect(screen.getByText('5 条结果')).toBeInTheDocument();
  });

  it('filters quick-open results with the path: operator', () => {
    const algebra = node({ name: 'Algebra', path: '/course/note_1' });
    const biology = node({
      id: 'note_2',
      sourceId: 'note_2',
      path: '/science/note_2',
      name: 'Biology',
    });

    render(
      <NotesSearchOverlay
        open
        resources={[algebra, biology]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole('combobox', { name: 'Search notes' }), {
      target: { value: 'path:science' },
    });
    expect(screen.getByRole('option', { name: /Biology/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Algebra/ })).toBeNull();
    // 操作符以完整 chips 展示，可一键移除
    expect(screen.getByText('path:science')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /移除标签 path:science/ }));
    expect(screen.getByRole('combobox', { name: 'Search notes' })).toHaveValue('');
  });

  it('filters quick-open results with generic key:value against metadata.props', () => {
    const done = node({
      name: 'Done note',
      metadata: { props: { Status: 'Done' } },
    });
    const draft = node({
      id: 'note_2',
      sourceId: 'note_2',
      path: '/course/note_2',
      name: 'Draft note',
      metadata: { props: { Status: 'Draft' } },
    });
    const bare = node({
      id: 'note_3',
      sourceId: 'note_3',
      path: '/course/note_3',
      name: 'Bare note',
    });

    render(
      <NotesSearchOverlay
        open
        resources={[done, draft, bare]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole('combobox', { name: 'Search notes' }), {
      target: { value: 'status:done' },
    });
    expect(screen.getByRole('option', { name: /Done note/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Draft note/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Bare note/ })).toBeNull();
    expect(screen.getByText('status:done')).toBeInTheDocument();
  });

  it('pushes key:value filters into full-text search before backend pagination', async () => {
    const done = node({
      name: 'Done note',
      metadata: { props: { Status: 'Done' } },
    });
    const draft = node({
      id: 'note_2',
      sourceId: 'note_2',
      name: 'Draft note',
      metadata: { props: { Status: 'Draft' } },
    });
    search.mockResolvedValue({ ok: true, value: [done, draft] });

    render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        initialQuery="formula status:done"
        searchDebounceMs={0}
        resources={[]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(search).toHaveBeenCalledWith(
      'formula',
      expect.objectContaining({
        propFilters: [{ key: 'status', value: 'done' }],
      }),
    ));
    expect(await screen.findByRole('option', { name: /Done note/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Draft note/ })).toBeNull();
  });

  it('loads more full-text results without clearing the current page', async () => {
    const batch = Array.from({ length: 30 }, (_, index) => node({
      id: `note_${index}`,
      sourceId: `note_${index}`,
      path: `/course/note_${index}`,
      name: `Formula ${index}`,
    }));
    search.mockResolvedValue({ ok: true, value: batch });

    render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        initialQuery="formula"
        searchDebounceMs={0}
        maxResults={3}
        resources={[]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findAllByRole('option')).toHaveLength(3);
    const loadMore = screen.getByRole('button', { name: 'Load more results' });
    fireEvent.click(loadMore);

    // 加载期间旧结果保留（不闪空），随后扩展到下一页
    expect(screen.getAllByRole('option').length).toBeGreaterThanOrEqual(3);
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(6));
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('only exposes a combobox popup relationship when its result list is rendered', async () => {
    const { rerender } = render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        resources={[]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole('combobox', { name: 'Search notes' });
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(input).not.toHaveAttribute('aria-controls');

    rerender(
      <NotesSearchOverlay
        open
        mode="quick-open"
        resources={[node()]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(input).toHaveAttribute('aria-expanded', 'true'));
    expect(input).toHaveAttribute('aria-controls');
  });

  it('makes result rows draggable with the workbench resource payload', () => {
    const onClose = vi.fn();
    render(
      <NotesSearchOverlay
        open
        resources={[node()]}
        onOpenResource={vi.fn()}
        onClose={onClose}
      />,
    );

    const option = screen.getByRole('option', { name: /Algebra/ });
    expect(option).toHaveAttribute('draggable', 'true');

    const stored = new Map<string, string>();
    const dataTransfer = {
      setData: (key: string, value: string) => stored.set(key, value),
      effectAllowed: 'none',
      dropEffect: 'none',
    };
    fireEvent.dragStart(option, { dataTransfer });

    expect(JSON.parse(stored.get('application/x-deepstudent-resource') ?? 'null')).toEqual({
      resourceId: 'note_1',
      resourceType: 'note',
      title: 'Algebra',
    });
    expect(stored.get('text/plain')).toBe('Algebra');

    // 拖拽被取消（dropEffect=none）：面板保持打开
    fireEvent.dragEnd(option, { dataTransfer: { dropEffect: 'none' } });
    expect(onClose).not.toHaveBeenCalled();

    // 落点接收后（dropEffect=copy）：资源已在别处打开，面板自动关闭
    fireEvent.dragEnd(option, { dataTransfer: { dropEffect: 'copy' } });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('expands full-text fetchLimit and hydrates local folder paths so path: never misses hits ranked past #72', async () => {
    const otherHits = Array.from({ length: 120 }, (_, index) => node({
      id: `note_other_${index}`,
      sourceId: `note_other_${index}`,
      path: `/general/note_other_${index}`,
      name: `General Theorem ${index}`,
      metadata: { snippet: 'contains theorem' },
    }));
    // 后端搜索返回裸路径 `/note_deep_hit`，而工作区内存中携带真实子目录 `/calculus/ch3/note_deep_hit`
    const backendHitBarePath = node({
      id: 'note_deep_hit',
      sourceId: 'note_deep_hit',
      path: '/note_deep_hit',
      name: 'Lagrange Mean Value',
      metadata: { snippet: '<b>theorem</b> in ch3' },
    });
    const localHydratedResource = {
      ...backendHitBarePath,
      path: '/calculus/ch3/note_deep_hit',
    };

    search.mockImplementation(async (_query: string, opts?: { limit?: number }) => {
      const all = [...otherHits, backendHitBarePath];
      return { ok: true, value: all.slice(0, opts?.limit ?? 30) };
    });

    render(
      <NotesSearchOverlay
        open
        initialMode="full-text"
        initialQuery="theorem path:calculus/ch3"
        searchDebounceMs={0}
        resources={[localHydratedResource, ...otherHits]}
        onOpenResource={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(search).toHaveBeenCalledWith(
      'theorem',
      expect.objectContaining({
        limit: expect.any(Number),
      }),
    ));
    const passedLimit = (search.mock.calls[0]?.[1] as { limit?: number } | undefined)?.limit ?? 0;
    expect(passedLimit).toBeGreaterThanOrEqual(5000);

    // 排在全局第 121 位的子目录笔记不会被 72 条截断漏检，且面包屑回填为真实目录
    expect(await screen.findByRole('option', { name: /Lagrange Mean Value/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /General Theorem 0/ })).toBeNull();
  });

  it('handles Android back dismissal via visibility guard when visible and yields when hidden', () => {
    const onClose = vi.fn();
    render(
      <NotesSearchOverlay
        open
        resources={[node()]}
        onOpenResource={vi.fn()}
        onClose={onClose}
      />,
    );

    const region = screen.getByRole('region', { name: 'Search notes' });
    // jsdom 默认 getClientRects 为空（模拟隐藏保活态）：返回键应让行不误关
    expect(handleAndroidBack()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    Object.defineProperty(region, 'getClientRects', {
      configurable: true,
      value: () => [{ width: 480, height: 320 }] as unknown as DOMRectList,
    });
    expect(handleAndroidBack()).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders only a single clear X button when query is non-empty (zero duplicate close X) and guards 80ms post-IME Enter/Escape', async () => {
    let fakeNow = 3_000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    const onOpenResource = vi.fn();
    const onClose = vi.fn();

    render(
      <NotesSearchOverlay
        open
        resources={[node({ name: '线性空间' })]}
        onOpenResource={onOpenResource}
        onClose={onClose}
      />,
    );

    // Empty query: neither Clear search nor Close search X button is rendered
    expect(screen.queryByRole('button', { name: /Clear search|清空/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Close search|关闭搜索/i })).toBeNull();

    const input = screen.getByRole('combobox', { name: 'Search notes' });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '线性' } });
    fireEvent.compositionEnd(input);

    // Non-empty query: single Clear X DsButton, zero duplicate Close X
    const clearBtn = screen.getByRole('button', { name: /Clear search|清空/i });
    expect(clearBtn).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Close search|关闭搜索/i })).toBeNull();

    // Trailing Enter & Escape within 80ms after compositionend do NOT open result or close overlay
    fakeNow = 3_030;
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onOpenResource).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Clicking Clear clears query and removes the clear button
    fireEvent.click(clearBtn);
    expect(input).toHaveValue('');
    expect(screen.queryByRole('button', { name: /Clear search|清空/i })).toBeNull();
    nowSpy.mockRestore();
  });
});
