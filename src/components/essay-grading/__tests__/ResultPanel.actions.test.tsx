import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SuggestionChange } from '@/essay-grading/suggestionAnchors';

const suggestion: SuggestionChange = {
  original: 'old',
  replacement: 'new',
  before: 'before',
  after: 'after',
  key: 'change-1',
};

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string) => ({
      'essay_grading:result_section.title': 'Result',
      'essay_grading:result_section.copy': 'Copy',
      'essay_grading:result_section.save_as_note': 'Save as note',
      'essay_grading:result_section.export': 'Export',
      'essay_grading:make_cards.label': 'Make cards',
      'essay_grading:make_cards.running': 'Making cards',
      'essay_grading:make_cards.disabled_grading': 'Wait for grading',
      'essay_grading:make_cards.disabled_no_result': 'No result',
      'essay_grading:mistakes.label': 'Save mistakes',
      'essay_grading:mistakes.none_available': '暂无可入库错误点',
    }[key] ?? key),
  }),
}));

vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/essay-grading/GradingStreamRenderer', () => ({
  GradingStreamRenderer: ({
    onApplySuggestion,
    onUndoSuggestion,
    banner,
  }: {
    onApplySuggestion?: (change: SuggestionChange) => void;
    onUndoSuggestion?: (change: SuggestionChange) => void;
    banner?: React.ReactNode;
  }) => (
    <div data-testid="mock-grading-stream-overview">
      {banner}
      <button type="button" onClick={() => onApplySuggestion?.(suggestion)}>Apply suggestion</button>
      <button type="button" onClick={() => onUndoSuggestion?.(suggestion)}>Undo suggestion</button>
    </div>
  ),
}));

import { ResultPanel } from '../ResultPanel';

describe('ResultPanel composed essay actions', () => {
  it('keeps anchored apply/undo, save-note, and CardAgent entry together', () => {
    const onApplySuggestion = vi.fn();
    const onUndoSuggestion = vi.fn();
    const onSaveAsNote = vi.fn();
    const onGenerateCards = vi.fn();

    render(
      <ResultPanel
        gradingResult="<section-annotation>graded</section-annotation>"
        isGrading={false}
        charCount={42}
        onCopyResult={vi.fn()}
        onExportResult={vi.fn()}
        currentRound={1}
        onApplySuggestion={onApplySuggestion}
        onUndoSuggestion={onUndoSuggestion}
        onSaveAsNote={onSaveAsNote}
        onGenerateCards={onGenerateCards}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Apply suggestion' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo suggestion' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save as note' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make cards' }));

    expect(onApplySuggestion).toHaveBeenCalledWith(suggestion);
    expect(onUndoSuggestion).toHaveBeenCalledWith(suggestion);
    expect(onSaveAsNote).toHaveBeenCalledTimes(1);
    expect(onGenerateCards).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Save as note' })).toHaveClass(
      '[@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
      '[@media(pointer:coarse)]:min-w-[var(--touch-target-size)]',
    );
    expect(screen.getByRole('button', { name: 'Make cards' })).toHaveClass(
      '[@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
    );
  });

  it('keeps card generation visible but disabled while grading', () => {
    render(
      <ResultPanel
        gradingResult="<section-annotation>partial</section-annotation>"
        isGrading
        charCount={10}
        onCopyResult={vi.fn()}
        onExportResult={vi.fn()}
        currentRound={1}
        onGenerateCards={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Make cards' })).toBeDisabled();
  });

  it('keeps its own title row until the first chunk arrives', () => {
    render(
      <ResultPanel
        gradingResult=""
        isGrading
        charCount={0}
        onCopyResult={vi.fn()}
        onExportResult={vi.fn()}
        currentRound={1}
      />,
    );

    expect(screen.getByText('Result')).toBeInTheDocument();
  });

  it('moves the title row into the section tab row once a result exists, without a floating counter', () => {
    render(
      <ResultPanel
        gradingResult="<section-annotation>graded</section-annotation>"
        isGrading={false}
        charCount={2765}
        onCopyResult={vi.fn()}
        onExportResult={vi.fn()}
        currentRound={1}
        onSaveAsNote={vi.fn()}
        error="Model hiccup"
      />,
    );

    expect(screen.queryByText('Result')).not.toBeInTheDocument();
    const tabRow = screen.getByTestId('section-tab-row');
    expect(tabRow).toContainElement(screen.getByRole('button', { name: 'Copy' }));
    expect(tabRow).toContainElement(screen.getByRole('button', { name: 'Save as note' }));
    expect(tabRow).toHaveTextContent('essay_grading:round.label');
    expect(screen.getByText('Model hiccup')).toBeInTheDocument();
    expect(screen.queryByText(/2765/)).not.toBeInTheDocument();
  });

  it('pages rounds from the result header at every width while the essay is collapsed', () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const renderPanel = (navigateRoundsInHeader: boolean) => render(
      <ResultPanel
        gradingResult="<section-annotation>graded</section-annotation>"
        isGrading={false}
        charCount={10}
        onCopyResult={vi.fn()}
        onExportResult={vi.fn()}
        currentRound={2}
        roundNavigation={{ currentIndex: 1, total: 3, onPrev, onNext }}
        navigateRoundsInHeader={navigateRoundsInHeader}
      />,
    );

    const collapsed = renderPanel(true);
    const previous = screen.getByRole('button', { name: 'common:aria.previous_round' });
    expect(previous).not.toHaveClass('md:hidden');
    fireEvent.click(previous);
    fireEvent.click(screen.getByRole('button', { name: 'common:aria.next_round' }));
    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
    collapsed.unmount();

    renderPanel(false);
    expect(screen.getByRole('button', { name: 'common:aria.previous_round' })).toHaveClass('md:hidden');
  });

  it('disables Save mistakes when 错误 0 and enables only when suggestions checkbox is opted in (S3-02)', () => {
    const onSaveMistakes = vi.fn();
    render(
      <ResultPanel
        gradingResult='<replace old="好" new="极好" reason="用词升级"/>'
        isGrading={false}
        charCount={24}
        onCopyResult={vi.fn()}
        onExportResult={vi.fn()}
        currentRound={1}
        onSaveMistakes={onSaveMistakes}
        mistakesFeedback={{ tone: 'success', message: '已将 1 条写入「作文错题」：bad grammar' }}
      />,
    );

    const saveBtn = screen.getByTestId('essay-save-mistakes-button');
    expect(saveBtn).toBeDisabled();
    expect(saveBtn).toHaveAttribute('title', '暂无可入库错误点');
    expect(screen.getByTestId('essay-mistakes-empty-hint')).toHaveTextContent('暂无可入库错误点');
    expect(screen.getByTestId('essay-mistakes-feedback-banner')).toHaveTextContent('作文错题');

    fireEvent.click(screen.getByTestId('essay-include-suggestions-checkbox'));
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(saveBtn);
    expect(onSaveMistakes).toHaveBeenCalledWith({ includeSuggestions: true });
  });

  it('shows the sentence filter bar only on the details tab and hides duplicate score bars on overview', () => {
    const richResult = [
      '<score total="48" max="60"><dim name="内容" score="16" max="20">紧扣主题</dim></score>',
      '这是一段<del reason="赘余">多余的</del>文字，同时有<replace old="普通" new="凝练" reason="用词升级"/>以及<good comment="句式灵动">精彩亮点</good>。',
      '<section-polish><polish original="原句" improved="润色句" reason="更流畅"/></section-polish>',
      '<section-model-essay>范文正文</section-model-essay>',
    ].join('\n');

    const { container } = render(
      <ResultPanel
        gradingResult={richResult}
        isGrading={false}
        charCount={richResult.length}
        onCopyResult={vi.fn()}
        onExportResult={vi.fn()}
        currentRound={1}
        compactMobileChrome={true}
      />,
    );

    // Compact mobile chrome keeps a single h-9 tab bar without duplicate 48/60 badge or sentence filter bar on overview
    const tabRow = screen.getByTestId('section-tab-row');
    expect(tabRow.className).toContain('h-9');
    expect(container.querySelector('[data-essay-score-badge]')).toBeNull();
    expect(screen.queryByTestId('essay-details-filter-bar')).toBeNull();

    // Switching to details reveals the single-row sentence filter bar and filters cards
    fireEvent.click(screen.getByRole('tab', { name: 'essay_grading:sections.tab_details' }));
    const filterBar = screen.getByTestId('essay-details-filter-bar');
    expect(filterBar).toBeInTheDocument();

    // Switching to polish or model essay hides the sentence filter bar again
    fireEvent.click(screen.getByRole('tab', { name: 'essay_grading:sections.tab_polish' }));
    expect(screen.queryByTestId('essay-details-filter-bar')).toBeNull();

    // Every tab's aria-controls resolves to a real role="tabpanel" element in the DOM (no dangling references)
    const allTabs = screen.getAllByRole('tab');
    expect(allTabs.length).toBeGreaterThan(1);
    for (const tabEl of allTabs) {
      const panelId = tabEl.getAttribute('aria-controls');
      expect(panelId).toBeTruthy();
      const panelEl = document.getElementById(panelId!);
      expect(panelEl).not.toBeNull();
      expect(panelEl?.getAttribute('role')).toBe('tabpanel');
      expect(panelEl?.getAttribute('aria-labelledby')).toBe(tabEl.id);
      if (tabEl.getAttribute('aria-selected') === 'true') {
        expect(panelEl?.hasAttribute('hidden')).toBe(false);
      } else {
        expect(panelEl?.hasAttribute('hidden')).toBe(true);
      }
    }

    // Keyboard ArrowRight moves focus and selection cleanly with valid panel visibility
    const activeBefore = screen.getByRole('tab', { selected: true });
    fireEvent.keyDown(activeBefore, { key: 'ArrowRight' });
    const activeAfter = screen.getByRole('tab', { selected: true });
    expect(activeAfter).not.toBe(activeBefore);
    expect(document.getElementById(activeAfter.getAttribute('aria-controls')!)?.hasAttribute('hidden')).toBe(false);
    expect(document.getElementById(activeBefore.getAttribute('aria-controls')!)?.hasAttribute('hidden')).toBe(true);
  });
});
