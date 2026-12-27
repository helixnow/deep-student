import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filterSegments, TranscriptPanel } from '../TranscriptPanel';
import { measureHits } from '../TranscriptMatchRail';
import { cueBounds, readingPosition, selectedCueText } from '../transcriptViewport';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import type { TranscriptSegment } from '../mediaTranscriptApi';

vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const segments: TranscriptSegment[] = ['点 P [x].*', 'İstanbul. 点 P [X].*', '点 (+) 点'].map((text, i) => ({
  idx: 4 * i, text, startMs: i * 5000, endMs: (i + 1) * 5000, status: 'done',
}));
const setup = () => {
  const seek = vi.fn();
  const node = (idx: number) => <TranscriptPanel segments={segments} activeSegmentIdx={idx}
    onSeek={seek} onQuoteSelection={vi.fn()} status="completed" progress={null} layout="side" />;
  const view = render(node(0));
  const viewport = screen.getByRole('list').parentElement!;
  const rows = screen.getAllByRole('listitem');
  const scroll = vi.fn();
  Object.defineProperties(viewport, {
    clientHeight: { value: 110, configurable: true },
    scrollHeight: { value: 400, configurable: true },
    scrollTo: { value: scroll },
  });
  rows.forEach((row, n) => Object.defineProperties(row, {
    offsetTop: { value: n * 130 },
    offsetHeight: { value: n === 1 ? 120 : 50 },
  }));
  const input = screen.getByRole('searchbox');
  const search = (value: string) => fireEvent.change(input, { target: { value } });
  return { seek, rows, viewport, input, search, scroll, advance: () => view.rerender(node(8)) };
};

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('transcript match navigation', () => {
  it('uses literal substrings, preserving original case and repeated matches', () => {
    const { search } = setup();
    search(' [x].* ');
    expect(Array.from(document.querySelectorAll('mark'), node => node.textContent)).toEqual(['[x].*', '[X].*']);
    search('(+');
    expect(screen.getByText('(+').tagName).toBe('MARK');
    search('点');
    expect(document.querySelectorAll('mark')).toHaveLength(4);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(filterSegments(segments, '.*?')).toHaveLength(0);
  });

  it('projects row centres and omits the rail for a short list', () => {
    const { viewport } = setup();
    expect(measureHits(viewport, segments).map(h => h.top)).toEqual([25, 190, 285].map(t => 8 + t * 94 / 400));
    Object.defineProperty(viewport, 'clientHeight', { value: 400 });
    expect(measureHits(viewport, segments)).toEqual([]);
  });

  it('previews, locates and cycles from a mark without confusing playback and search', () => {
    const { search, input, seek, scroll, rows } = setup();
    search('点');
    const mark = document.querySelector('[data-match-id="8"]')!;
    fireEvent.pointerEnter(mark);
    expect(document.querySelector('.transcript-match-preview')?.textContent).toContain('00:10');
    fireEvent.click(mark);
    expect(seek).not.toHaveBeenCalled();
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ top: 239 }));
    expect(rows[0].querySelector('[aria-current=true]')).toBeTruthy();
    expect(rows[2]).toHaveAttribute('data-match-current', 'true');
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(seek).toHaveBeenLastCalledWith(segments[1]);
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    expect(seek).toHaveBeenCalledTimes(1);
    search('zzz');
    expect(document.querySelector('.transcript-rail')).toBeNull();
  });

  it('keeps a manually located cue in view when clearing the filter', () => {
    vi.useFakeTimers();
    const { search, input, seek, scroll, advance } = setup();
    search('点');
    fireEvent.click(document.querySelector('[data-match-id="8"]')!);
    fireEvent.keyDown(input, { key: 'Escape' });
    act(() => { vi.advanceTimersByTime(50); });
    expect(input).toHaveValue('');
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ top: 239 }));
    expect(scroll).toHaveBeenCalledTimes(2);
    advance();
    expect(scroll).toHaveBeenCalledTimes(2);
    expect(seek).not.toHaveBeenCalled();
  });

  it('remembers a clipped first visible cue through an empty query result', () => {
    vi.useFakeTimers();
    const { viewport, input, search, advance, seek } = setup();
    viewport.scrollTop = 151;
    fireEvent.wheel(viewport);
    expect(readingPosition(viewport)).toEqual({ idx: 4, offset: 21 });
    search('没有命中');
    expect(readingPosition(viewport)).toBeNull();
    fireEvent.keyDown(input, { key: 'Escape' });
    // The rows were unmounted by the empty filter. Supply their post-layout offsets.
    const row = screen.getAllByRole('listitem')[1];
    Object.defineProperties(row, { offsetTop: { value: 150 }, offsetHeight: { value: 120 } });
    act(() => { vi.advanceTimersByTime(50); });
    advance();
    expect(viewport.scrollTop).toBe(171);
    expect(seek).not.toHaveBeenCalled();
  });

  it('aligns the first highlighted word inside a paragraph taller than the viewport', () => {
    const { viewport, rows, search, input, scroll } = setup();
    search('点');
    const mark = rows[1].querySelector('mark')!;
    Object.defineProperty(mark, 'getClientRects', { value: () => [{ top: 224, height: 16 }] });
    expect(cueBounds(viewport, rows[1])).toEqual({ top: 224, height: 16 });
    fireEvent.click(document.querySelector('[data-match-id="4"]')!);
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ top: 224 - 94 * 0.35 }));
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ top: 177 }));
  });

  it('clips drag selection to rendered text and excludes filtered cues and time labels', () => {
    const filtered = segments.map((s, i) => ({ ...s, text: ['前一定位甲', '隐藏段', '乙定位末尾'][i] }));
    const save = vi.fn();
    render(<TranscriptPanel segments={filtered} activeSegmentIdx={0} onSeek={vi.fn()}
      onSaveNoteFromSelection={save} status="completed" progress={null} layout="side" />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '定位' } });
    const list = screen.getByRole('list').parentElement!;
    const marks = list.querySelectorAll('mark');
    const range = document.createRange();
    range.setStart(marks[0].firstChild!, 1);
    range.setEnd(marks[1].firstChild!, 1);
    const input = window.getSelection()!;
    input.removeAllRanges();
    input.addRange(range);
    fireEvent(document, new Event('selectionchange'));
    const visible = [filtered[0], filtered[2]];
    expect(selectedCueText(list, visible, input)).toEqual({ text: '位甲\n乙定', segments: visible });
    fireEvent.click(screen.getByRole('button', { name: '时间戳笔记' }));
    expect(save).toHaveBeenCalledWith(visible, '位甲\n乙定');
    expect(selectedCueText(list, visible, input)).toBeNull();
  });

  it.each(['wheel', 'touch', 'select', 'keyboard'])('preserves manual %s while the active cue changes', mode => {
    vi.useFakeTimers();
    const { viewport, scroll, advance, seek } = setup();
    if (mode === 'wheel') fireEvent.wheel(viewport);
    if (mode === 'touch') fireEvent.touchMove(viewport);
    if (mode === 'keyboard') fireEvent.keyDown(viewport, { key: 'PageDown' });
    if (mode === 'select') fireEvent.click(screen.getByRole('button', { name: '选择字幕段' }));
    act(() => { vi.advanceTimersByTime(11000); });
    advance();
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '定位到当前播放' }));
    act(() => { vi.advanceTimersByTime(50); });
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(seek).not.toHaveBeenCalled();
  });
});


describe('transcript selection lifetime', () => {
  const select = () => {
    const save = vi.fn();
    const translate = vi.fn();
    vi.mocked(copyTextToClipboard).mockClear();
    const panel = (rows: TranscriptSegment[], active = 0) =>
      <><p data-testid="elsewhere">另一块正文</p>
        <TranscriptPanel segments={rows} activeSegmentIdx={active} onSeek={vi.fn()}
          onSaveNoteFromSelection={save} onTranslateSelection={translate}
          status="completed" progress={null} layout="side" /></>;
    const view = render(panel(segments));
    const span = view.container.querySelector('[data-cue-index="4"] [data-cue-text]')!;
    const selection = window.getSelection()!;
    const choose = (text: Node) => {
      const range = document.createRange();
      range.selectNodeContents(text);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    choose(span);
    fireEvent(document, new Event('selectionchange'));
    const toolbar = screen.getByTestId('transcript-text-selection-bar');
    const submit = toolbar.querySelectorAll('button');
    return { save, translate, selection, toolbar, submit, choose,
      update: (rows: TranscriptSegment[]) => view.rerender(panel(rows, 8)) };
  };

  it.each(['text', 'start', 'end', 'fail', 'remove'])('closes the old range after a selected cue changes (%s)', mode => {
    const { update, selection, toolbar, save } = select();
    const rows = segments.map(s => ({ ...s }));
    if (mode === 'text') rows[1].text = '更新后的原文';
    if (mode === 'start') rows[1].startMs += 100;
    if (mode === 'end') rows[1].endMs += 100;
    if (mode === 'fail') rows[1].status = 'failed';
    if (mode === 'remove') rows.splice(1, 1);
    update(rows);
    expect(toolbar).not.toBeInTheDocument();
    expect(selection.toString()).toBe('');
    expect(save).not.toHaveBeenCalled();
  });

  it('retains the current range across a sibling edit, append, and playhead change', () => {
    const { update, selection, toolbar, save } = select();
    const rows = segments.map(s => ({ ...s }));
    rows[0].text = '无关段变化';
    rows.push({ ...segments[2], idx: 16, startMs: 16000, endMs: 18000 });
    update(rows);
    expect(selection.toString()).toBe(segments[1].text);
    expect(toolbar).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '时间戳笔记' }));
    expect(save).toHaveBeenCalledWith([rows[1]], rows[1].text);
    expect(save.mock.calls[0][0][0]).toBe(rows[1]);
  });

  it.each([0, 1, 2, 3])('does not submit or remove an outside range before selectionchange (%i)', i => {
    const { choose, selection, save, translate, submit } = select();
    choose(screen.getByTestId('elsewhere'));
    fireEvent.click(submit[i]);
    expect(selection.toString()).toBe('另一块正文');
    expect(save).not.toHaveBeenCalled();
    expect(translate).not.toHaveBeenCalled();
    expect(copyTextToClipboard).not.toHaveBeenCalled();
  });

  it('invalidates a hidden cue without removing the selection of another panel', () => {
    const { choose, selection, toolbar } = select();
    choose(screen.getByTestId('elsewhere'));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '(+)' } });
    expect(toolbar).not.toBeInTheDocument();
    expect(selection.toString()).toBe('另一块正文');
  });
});

describe('long transcript searches', () => {
  const cues = Array.from({ length: 120 }, (_, i): TranscriptSegment => ({
    idx: i * 2, startMs: i * 1000, endMs: i * 1000 + 900, status: 'done',
    text: i === 1 || i === 118 ? `定位第${i}句` : `第${i}句`,
  }));

  it('retains the native transcript through narrow and empty searches without exposing hidden controls', () => {
    const seek = vi.fn();
    const panel = (rows: TranscriptSegment[]) => <TranscriptPanel segments={rows} activeSegmentIdx={0}
      onSeek={seek} status="completed" progress={null} layout="side" />;
    const view = render(panel(cues));
    const search = screen.getByRole('searchbox');
    const original = screen.getByRole('list');
    const first = original.firstElementChild;
    fireEvent.change(search, { target: { value: '定位' } });
    expect(original).not.toBeVisible();
    const filtered = screen.getByRole('list');
    expect(filtered.children).toHaveLength(2);
    fireEvent.keyDown(filtered.lastElementChild!.firstElementChild!, { key: 'Enter' });
    expect(seek).toHaveBeenCalledWith(cues[118]);
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(seek).toHaveBeenLastCalledWith(cues[1]);
    fireEvent.change(search, { target: { value: '未命中' } });
    expect(screen.queryByRole('list')).toBeNull();
    const replacement = { ...cues[119], text: '导入的新末句' };
    view.rerender(panel([...cues.slice(0, -1), replacement]));
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.getByRole('list')).toBe(original);
    expect(original.firstElementChild).toBe(first);
    expect(original.children).toHaveLength(cues.length);
    fireEvent.keyDown(screen.getByText(replacement.text).closest('[role="button"]')!, { key: ' ' });
    expect(seek).toHaveBeenLastCalledWith(replacement);
  });

  it('does not rebuild a hidden copy while a broad search is narrowed', () => {
    render(<TranscriptPanel segments={cues} activeSegmentIdx={0} onSeek={vi.fn()}
      status="completed" progress={null} layout="side" />);
    const search = screen.getByRole('searchbox');
    const viewport = screen.getByRole('list').parentElement!;
    fireEvent.change(search, { target: { value: '第1' } });
    expect(screen.getByRole('list').children).toHaveLength(31);
    fireEvent.change(search, { target: { value: '第119句' } });
    expect(viewport.querySelectorAll('li')).toHaveLength(1);
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(viewport.querySelectorAll('li')).toHaveLength(cues.length);
  });

  it('uses only matching rows for native excerpts and shift selection across distant cues', () => {
    const save = vi.fn();
    render(<TranscriptPanel segments={cues} activeSegmentIdx={0} onSeek={vi.fn()}
      onSaveNoteFromSelection={save} status="completed" progress={null} layout="side" />);
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: '定位' } });
    const list = screen.getByRole('list');
    const text = list.querySelectorAll('[data-cue-text]');
    const range = document.createRange();
    range.setStart(text[0], 0);
    range.setEnd(text[1], text[1].childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent(document, new Event('selectionchange'));
    fireEvent.click(screen.getByTestId('transcript-text-selection-bar').querySelector('button')!);
    expect(save).toHaveBeenCalledWith([cues[1], cues[118]], '定位第1句\n定位第118句');
    fireEvent.click(screen.getByRole('button', { name: '选择字幕段' }));
    fireEvent.click(list.firstElementChild!.firstElementChild!);
    fireEvent.keyDown(list.lastElementChild!.firstElementChild!, { key: 'Enter', shiftKey: true });
    fireEvent.click(screen.getByRole('button', { name: '时间戳笔记' }));
    expect(save).toHaveBeenLastCalledWith([cues[1], cues[118]]);
  });
});
