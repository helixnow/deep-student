import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { EssayWords } from '../EssayText';
import { StreamingAnnotatedText } from '../StreamingAnnotatedText';
import { ResultPanel } from '../ResultPanel';
import { SentenceDetailView } from '../SentenceDetailView';
import { parseStreamingContent } from '@/essay-grading/streamingMarkerParser';
import { buildSuggestionChange, applyAnchoredReplacement } from '@/essay-grading/suggestionAnchors';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const content = '街上只有15瓦。\n我说<replace old="只有15瓦" new="只有 16.5瓦" reason="灯泡只有15瓦，却照亮了整条小巷。"/>，照亮了小巷。<good>六十多分</good>';
const parsed = parseStreamingContent(content, true);
const index = parsed.markers.findIndex(m => m.type === 'replace');
const measures = (el: Element) => [...el.querySelectorAll('.essay-measure')].map(e => e.textContent);

describe('作文展示排版及批注定位', () => {
  it('保护短量值，保留用户输入和 Unicode 字符，不截取长编号尾部', () => {
    const text = '🌙 只有15瓦，六十多分，-3.5 ℃，4 km，15\u00a0W，2\n瓦，1234567890123瓦，A15mm，14minutes';
    const { container } = render(<EssayWords text={text} />);
    expect(container.textContent).toBe(text);
    expect(measures(container)).toEqual(['15瓦', '六十多分', '-3.5 ℃', '4 km', '15\u00a0W']);
  });

  it('显示批注与原文时使用相同的量词排版，采纳和撤销不改变重复词中的第一处', () => {
    const apply = vi.fn();
    const undo = vi.fn();
    const change = buildSuggestionChange(parsed.markers, index)!;
    const props = { text: content, isStreaming: false, showScore: false, onApplySuggestion: apply, onUndoSuggestion: undo };
    const { container, rerender, getByText } = render(<StreamingAnnotatedText {...props} />);
    const marker = container.querySelector<HTMLElement>(`[data-marker-index="${index}"]`)!;
    fireEvent.click(marker.querySelector('.essay-measure')!);
    const card = document.getElementById(marker.getAttribute('aria-controls')!)!;
    expect(measures(card)).toEqual(['15瓦', '16.5瓦', '15瓦']);
    fireEvent.click(getByText('essay_grading:markers.apply'));
    expect(apply).toHaveBeenCalledWith(change);
    const before = '街上只有15瓦。\n我说只有15瓦，照亮了小巷。六十多分';
    const applied = applyAnchoredReplacement(before, change.original, change.replacement, change.before, change.after)!;
    expect(applied.index).toBe(before.lastIndexOf('只有15瓦'));
    rerender(<StreamingAnnotatedText {...props} appliedSuggestionKeys={new Set([change.key!])} />);
    expect(marker.textContent).toBe(change.replacement);
    expect(measures(marker)).toEqual(['16.5瓦']);
    fireEvent.click(getByText('essay_grading:markers.undo'));
    expect(undo).toHaveBeenCalledWith(change);
    expect(applyAnchoredReplacement(applied.text, change.replacement, change.original, change.before, change.after)?.text).toBe(before);
    fireEvent.click(getByText('#1 · ¶2'));
    expect(document.activeElement).toBe(marker);
    fireEvent.keyDown(card, { key: 'Escape' });
    expect(marker.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(marker);
    expect(card.getAttribute('aria-hidden')).toBe('true');
  });

  it.each([
    ['CRLF', '\r\n\r\n'],
    ['空格', '\n \n'],
    ['制表符与全角空格', '\n\t　\n'],
  ])('%s 空行不占用段号，行内详情和逐句卡片都指向原文第四段', (_, separator) => {
    const lines = ['Harbor map', '  The first boat.', '\tAnother boat.', '　　It were quiet.'];
    const originalText = lines.join(separator);
    const gradingResult = originalText
      .replace('first', '<good>first</good>')
      .replace('It were', '<err type="grammar" fix="It was">It were</err>');
    const { container, getAllByRole, getByText } = render(
      <ResultPanel gradingResult={gradingResult} originalText={originalText} isGrading={false}
        charCount={gradingResult.length} currentRound={2} onCopyResult={() => true} onExportResult={() => {}} />,
    );
    const readings = [...container.querySelectorAll('.essay-reading')];
    expect(readings.map(node => node.textContent)).toEqual(lines);
    const marker = getByText('It were');
    expect(marker.closest('[data-essay-paragraph]')).toHaveAttribute('data-essay-paragraph', '4');
    fireEvent.click(marker);
    fireEvent.click(getByText('#2 · ¶4'));
    expect(marker).toHaveFocus();
    fireEvent.click(getAllByRole('tab')[1]);
    expect(container.querySelector('[role="button"][aria-pressed="true"]')).toHaveTextContent('#2 · ¶4');
  });

  it('筛选切换保留学生原文，逐句详情使用相同的编号和断行规则', () => {
    const { container, rerender } = render(<StreamingAnnotatedText text={content} isStreaming={false} markerFilter="highlights" />);
    expect(container.querySelector('[data-essay-paragraph="2"] .essay-reading')?.textContent).toBe('我说只有15瓦，照亮了小巷。六十多分');
    const onMarkerSelect = vi.fn();
    rerender(<SentenceDetailView markers={parsed.markers} onMarkerSelect={onMarkerSelect} />);
    const detail = container.querySelector('.essay-detail-change')!;
    expect(measures(detail)).toEqual(['15瓦', '16.5瓦']);
    fireEvent.click(detail.querySelector('.essay-measure')!);
    expect(onMarkerSelect).toHaveBeenCalledWith(index);
  });

  it('跨段换卡聚焦等价导航按钮，Esc 收起并回到第二段', () => {
    const { container, getByLabelText } = render(
      <StreamingAnnotatedText text={'<good>第一处</good>\n另起一段，<note comment="举例">第二处</note>'} isStreaming={false} showScore={false} />,
    );
    const [first, second] = container.querySelectorAll<HTMLElement>('[data-marker-index]');
    fireEvent.click(first);
    fireEvent.click(getByLabelText('essay_grading:result_ui.annotation_next'));
    const next = getByLabelText('essay_grading:result_ui.annotation_next');
    expect(document.activeElement).toBe(next);
    expect(second.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(next, { key: 'Escape' });
    expect(second.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(second);
  });

  it('数学负号、带千分位的小数和复合单位连排，过长编号不局部包裹', () => {
    const text = '−12°C，9,999.99公里，17 μg/m³，200 kWh，3.5 km/h，123456789.12公里';
    const { container } = render(<EssayWords text={text} />);
    expect(measures(container)).toEqual(['−12°C', '9,999.99公里', '17 μg/m³', '200 kWh', '3.5 km/h']);
    expect(container.textContent).toBe(text);
  });

  it('流式正文在单位到达时合排，不向流内容插入字符', () => {
    const { container, rerender } = render(<StreamingAnnotatedText text="只有15" isStreaming />);
    expect(measures(container)).toEqual([]);
    rerender(<StreamingAnnotatedText text="只有15瓦" isStreaming />);
    expect(measures(container)).toEqual(['15瓦']);
    expect(container.querySelector('.essay-reading')?.textContent).toBe('只有15瓦');
  });
});

describe('批注视图切换', () => {
  it('保留兼容筛选，遇到不同类型切回全部并保持原下标', () => {
    const text = '<del reason="去掉">从前</del>我们在这里唱歌。\n校园里有灯光。\n<good comment="美">晴朗的一天。</good>';
    const { container, getAllByRole, getByTestId } = render(
      <ResultPanel gradingResult={text} isGrading={false} charCount={text.length} currentRound={1}
        onCopyResult={() => true} onExportResult={() => {}} />,
    );
    const [overview, details] = getAllByRole('tab');
    const filters = () => getByTestId('essay-details-filter-bar').querySelectorAll('button');
    fireEvent.click(details);
    fireEvent.click(filters()[1]);
    fireEvent.click(overview);
    fireEvent.click(container.querySelector('[data-marker-index="0"]')!);
    fireEvent.click(details);
    expect(filters()[1]).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelector('[role="button"][aria-pressed="true"]')).toHaveTextContent('从前');
    fireEvent.click(overview);
    fireEvent.click(container.querySelector('[data-marker-index="2"]')!);
    fireEvent.click(details);
    expect(filters()[0]).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelectorAll('[role="button"][aria-pressed="true"]')).toHaveLength(1);
    expect(container.querySelector('[role="button"][aria-pressed="true"]')).toHaveTextContent('晴朗的一天。');
  });

  it('原句聚焦时直接 Esc 会打断展开滚动并定位原句', () => {
    const { container } = render(<StreamingAnnotatedText text="<good>建议</good>" isStreaming={false} showScore={false} />);
    const mark = container.querySelector<HTMLElement>('[data-marker-index]')!;
    mark.scrollIntoView = vi.fn();
    mark.focus();
    fireEvent.keyDown(mark, { key: 'Enter' });
    fireEvent.keyDown(mark, { key: 'Escape' });
    expect(mark).toHaveAttribute('aria-expanded', 'false');
    expect(mark).toHaveFocus();
    expect(mark.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'instant' });
  });
});
