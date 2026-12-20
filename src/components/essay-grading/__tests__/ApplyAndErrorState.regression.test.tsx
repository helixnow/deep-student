import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { StreamingAnnotatedText } from '../StreamingAnnotatedText';
import { ScoreCard } from '../ScoreCard';
import { ResultPanel } from '../ResultPanel';
import { parseStreamingContent } from '@/essay-grading/streamingMarkerParser';
import { buildSuggestionChange } from '@/essay-grading/suggestionAnchors';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      (typeof opts?.defaultValue === 'string' ? opts.defaultValue : key),
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

describe('Essay grading regressions (apply rendering, radar viewBox, model settings CTA)', () => {
  it('renders accepted replacement text immediately in StreamingAnnotatedText when applied', () => {
    const content =
      'Nowadays many students <replace old="spends" new="spend" reason="subject-verb agreement"/> too much time.';
    const parsed = parseStreamingContent(content, true);
    const replaceIdx = parsed.markers.findIndex((m) => m.type === 'replace');
    const change = buildSuggestionChange(parsed.markers, replaceIdx);
    expect(change?.key).toBeTruthy();

    const { container, rerender } = render(
      <StreamingAnnotatedText
        text={content}
        preParsedResult={parsed}
        isStreaming={false}
        appliedSuggestionKeys={new Set()}
      />
    );
    expect(container.textContent).toContain('spends');
    expect(container.querySelector('[data-marker-applied="true"]')).toBeNull();

    rerender(
      <StreamingAnnotatedText
        text={content}
        preParsedResult={parsed}
        isStreaming={false}
        appliedSuggestionKeys={new Set([change!.key!])}
      />
    );

    const appliedEl = container.querySelector('[data-marker-applied="true"]');
    expect(appliedEl).not.toBeNull();
    expect(appliedEl?.textContent).toBe('spend');
    expect(container.textContent).not.toContain('spends');
  });

  it('reserves the score row while grading, then shows dimensions only on request', () => {
    const text = 'Read <good>this</good> paragraph.';
    const { container, rerender } = render(<StreamingAnnotatedText text={text} isStreaming />);
    const paragraph = container.querySelector('[data-essay-paragraph="1"]');
    const pending = screen.getByRole('status');
    expect(pending).toHaveClass('h-12');
    expect(pending.compareDocumentPosition(paragraph!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    const result = text + '<score total="6" max="9"><dim name="Task" score="6" max="9">Review this</dim></score>';
    rerender(<StreamingAnnotatedText text={result} isStreaming={false} />);
    expect(container.querySelector('.essay-score-header')).toHaveClass('h-12');
    const toggle = screen.getByRole('button', { name: 'score.dimensions' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Review this')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText('Review this')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.queryByText('Review this')).toBeNull();
  });

  it('uses overflow-visible and generous viewBox padding on ScoreCard RadarChart', () => {
    const { container } = render(
      <ScoreCard
        score={{
          total: 28,
          maxTotal: 40,
          grade: 'good',
          dimensions: [
            { name: '内容与立意', score: 8, maxScore: 10 },
            { name: '结构与衔接', score: 7, maxScore: 10 },
            { name: '语言与表达', score: 6, maxScore: 10 },
            { name: '语法与规范', score: 7, maxScore: 10 },
          ],
          summary: 'Good structure.',
        }}
      />
    );

    const radar = screen.getByRole('button', { name: 'score.view_radar' });
    expect(radar).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(radar);
    const svg = container.querySelector('svg[viewBox="0 0 360 268"]');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('class')).toContain('overflow-visible');
  });

  it('shows direct Open Model Settings button in ResultPanel error banner when API key or model is missing', () => {
    const onOpenModelSettings = vi.fn();
    render(
      <ResultPanel
        gradingResult=""
        isGrading={false}
        charCount={0}
        onCopyResult={() => true}
        onExportResult={() => {}}
        currentRound={1}
        error="未配置 API 密钥，请前往设置添加"
        errorKind="api_key_missing"
        hasConfiguredModels={false}
        onOpenModelSettings={onOpenModelSettings}
        canRetry={false}
      />
    );

    const btn = screen.getByTestId('essay-open-model-settings');
    fireEvent.click(btn);
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
  });
});
