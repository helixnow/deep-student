import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TargetPanel } from '../TargetPanel';
import {
  isTranslationModelConfigError,
  normalizeTranslationErrorMessage,
} from '@/translation/useTranslationStream';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      (typeof opts?.defaultValue === 'string' ? opts.defaultValue : key),
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const baseProps = {
  sourceText: 'Hello world',
  srcLang: 'en',
  tgtLang: 'zh-CN',
  translatedText: '你好，世界',
  isTranslating: false,
  isSyncScroll: false,
  setIsSyncScroll: vi.fn(),
  isEditingTranslation: false,
  editedTranslation: '',
  setEditedTranslation: vi.fn(),
  onCancelEdit: vi.fn(),
  onSaveEditedTranslation: vi.fn(),
  translationQuality: null,
  onRateTranslation: vi.fn(),
  targetCharCount: 5,
  onEditTranslation: vi.fn(),
  onSpeak: vi.fn(),
  isSpeaking: false,
  onCopyResult: vi.fn(() => true),
  onExportTranslation: vi.fn(),
};

describe('Translation TargetPanel & error regressions', () => {
  it('renders a dedicated non-overlapping desktop header row instead of an absolute floating capsule', () => {
    render(<TargetPanel {...baseProps} />);
    const header = screen.getByTestId('translation-target-header');
    expect(header.className).not.toContain('absolute');
    expect(header.className).toContain('shrink-0');
  });

  it('normalizes raw model2 backend error into learner-friendly copy without internal jargon', () => {
    const friendly = normalizeTranslationErrorMessage(
      '未配置翻译模型或model2',
      '尚未配置翻译模型，请先在设置中添加可用模型',
      '翻译失败',
    );
    expect(friendly).toBe('尚未配置翻译模型，请先在设置中添加可用模型');
    expect(friendly.toLowerCase()).not.toContain('model2');
    expect(isTranslationModelConfigError(friendly)).toBe(true);
  });

  it('shows direct Open Model Settings button in TargetPanel when translation model is not configured', () => {
    const onOpenModelSettings = vi.fn();
    render(
      <TargetPanel
        {...baseProps}
        translatedText=""
        error="尚未配置翻译模型，请先在设置中添加可用模型"
        onOpenModelSettings={onOpenModelSettings}
      />,
    );

    const btn = screen.getByTestId('translation-open-model-settings');
    fireEvent.click(btn);
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
  });
});
