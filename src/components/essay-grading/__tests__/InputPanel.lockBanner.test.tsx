import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { EssayTextStats } from '@/essay-grading/textStats';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'essay_grading:grading_lock.hint': '批改进行中，输入已暂时锁定',
      'essay_grading:actions.cancel_grading': '取消批改',
      'essay_grading:actions.grade': '开始批改',
    }[key] ?? key),
    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
  }),
}));

vi.mock('@/components/shared/UnifiedDragDropZone', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  FILE_TYPES: { IMAGE: 'image' },
}));

vi.mock('@/components/shared/UnifiedModelSelector', () => ({
  UnifiedModelSelector: ({ className }: { className?: string }) => (
    <div data-testid="model-selector" className={className} />
  ),
}));

vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../../ui/shad/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../../ui/app-menu', () => ({
  AppSelect: () => <div data-testid="app-select" />,
}));

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ESSAY_MAX_CHARS, InputPanel } from '../InputPanel';

const emptyStats: EssayTextStats = {
  hanChars: 0,
  englishWords: 0,
  punctuationTotal: 0,
  cnPunctuation: 0,
  enPunctuation: 0,
  nonWhitespaceChars: 0,
  totalChars: 0,
  lineCount: 0,
  paragraphCount: 0,
};

function makeProps(overrides: Partial<React.ComponentProps<typeof InputPanel>> = {}): React.ComponentProps<typeof InputPanel> {
  return {
    inputText: '',
    setInputText: vi.fn(),
    modeId: 'ielts',
    setModeId: vi.fn(),
    modes: [{
      id: 'ielts',
      name: '雅思大作文',
      description: '',
      system_prompt: '',
      score_dimensions: [],
      total_max_score: 9,
      is_builtin: true,
      created_at: '',
      updated_at: '',
    }],
    modelId: 'm1',
    setModelId: vi.fn(),
    models: [{ id: 'm1', name: 'deepseek-v4', model: 'deepseek-v4', is_default: true }],
    essayType: '',
    setEssayType: vi.fn(),
    gradeLevel: '',
    setGradeLevel: vi.fn(),
    isGrading: false,
    onFilesDropped: vi.fn(),
    ocrMaxFiles: 5,
    customPrompt: '',
    setCustomPrompt: vi.fn(),
    showPromptEditor: false,
    setShowPromptEditor: vi.fn(),
    onSavePrompt: vi.fn(),
    onRestoreDefaultPrompt: vi.fn(),
    onClear: vi.fn(),
    onGrade: vi.fn(),
    onCancelGrading: vi.fn(),
    charCount: 0,
    textStats: emptyStats,
    currentRound: 1,
    uploadedImages: [],
    ...overrides,
  };
}

describe('InputPanel idle lock banner & cancel guard', () => {
  it.each([
    { free: 0, accepted: '' },
    { free: 2, accepted: '𠮷🎓' },
  ])('preserves the existing suffix and caret when pasting with $free characters free', ({ free, accepted }) => {
    const prefix = '开篇';
    const suffix = 'a'.repeat(ESSAY_MAX_CHARS - 4 - free) + '结尾';
    const paste = '𠮷🎓Extra';
    function Editor() {
      const [text, setText] = React.useState(prefix + suffix);
      return <InputPanel {...makeProps({ inputText: text, setInputText: setText })} />;
    }
    render(<Editor />);
    const body = screen.getByRole('textbox', { name: 'essay_grading:input_section.title' }) as HTMLTextAreaElement;
    body.focus();
    const caret = prefix.length + paste.length;
    fireEvent.input(body, {
      inputType: 'insertFromPaste',
      target: { value: prefix + paste + suffix, selectionStart: caret, selectionEnd: caret },
    });
    expect(body.value.slice(-2)).toBe('结尾');
    expect(body.value).toBe(prefix + accepted + suffix);
    expect(body.selectionStart).toBe(prefix.length + accepted.length);
    expect(showGlobalNotification).toHaveBeenLastCalledWith(
      'warning', free ? 'essay_grading:char_limit.truncated' : 'essay_grading:char_limit.reached',
    );
  });

  it('fills the sample and returns focus to the essay body', () => {
    const ref = React.createRef<HTMLTextAreaElement>();
    const props = makeProps({ setTopicText: vi.fn() });
    render(<InputPanel ref={ref} {...props} />);
    fireEvent.click(screen.getByText('essay_grading:workbench.sample.fill_button'));
    expect(props.setInputText).toHaveBeenCalledWith('essay_grading:workbench.sample.content');
    expect(props.setTopicText).toHaveBeenCalledWith('essay_grading:workbench.sample.topic');
    expect(screen.getByRole('textbox', { name: 'essay_grading:input_section.title' })).toHaveFocus();
  });

  it('never renders the grading-lock banner when idle and keeps empty submit disabled', () => {
    render(<InputPanel {...makeProps({ isGrading: false, inputText: '' })} />);

    expect(screen.queryByTestId('essay-grading-lock-banner')).toBeNull();
    expect(screen.queryByText('批改进行中，输入已暂时锁定')).toBeNull();
    expect(screen.getByTestId('essay-grade-submit-desktop')).toBeDisabled();
    expect(screen.getByTestId('essay-grade-submit-mobile')).toBeDisabled();
  });

  it('renders the lock banner without duplicate inline cancel button and cancels via the single footer control', () => {
    const onCancelGrading = vi.fn();
    render(
      <InputPanel
        {...makeProps({
          isGrading: true,
          inputText: 'Essay body content',
          charCount: 18,
          onCancelGrading,
        })}
      />,
    );

    const banner = screen.getByTestId('essay-grading-lock-banner');
    expect(banner).toHaveTextContent('批改进行中，输入已暂时锁定');
    expect(screen.queryByTestId('essay-cancel-grading-inline')).toBeNull();

    const cancelBtn = screen.getByTestId('essay-cancel-grading-footer');
    fireEvent.click(cancelBtn);
    fireEvent.click(screen.getByTestId('essay-cancel-grading-footer'));
    expect(onCancelGrading).toHaveBeenCalledTimes(1);
  });

  it('constrains UnifiedModelSelector width and wraps footer controls cleanly for narrow split-tiles', () => {
    const { container } = render(<InputPanel {...makeProps()} />);

    const modelSelector = screen.getByTestId('model-selector');
    expect(modelSelector.className).toContain('max-w-[140px]');
    expect(modelSelector.className).toContain('sm:max-w-[180px]');
    expect(modelSelector.className).toContain('min-w-0');
    expect(modelSelector.className).toContain('shrink');
    expect(modelSelector.className).toContain('truncate');

    const footer = container.querySelector('.essay-input-footer');
    expect(footer?.className).toContain('flex-wrap');
    expect(footer?.className).toContain('min-w-0');
  });
});
