import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TargetPanel } from '../TargetPanel';
import { useTranslationStreamBridge } from '@/translation/translationStreamBridge';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      (typeof opts?.defaultValue === 'string' ? opts.defaultValue : key),
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../ComparisonView', () => ({
  ComparisonView: () => <div data-testid="mock-comparison-view">comparison</div>,
}));

const baseProps = {
  sourceText: 'Hello world\n\nSecond paragraph',
  srcLang: 'en',
  tgtLang: 'zh-CN',
  translatedText: '',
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
  targetCharCount: 0,
  onEditTranslation: vi.fn(),
  onSpeak: vi.fn(),
  isSpeaking: false,
  onCopyResult: vi.fn(() => true),
  onExportTranslation: vi.fn(),
};

describe('Translation error banner deduplication, comparison view CTA & dead bridge cleanup', () => {
  afterEach(() => {
    cleanup();
  });

  it('keeps Open Model Settings CTA visible inside TargetPanel even when switched to paragraph comparison view', () => {
    const onOpenModelSettings = vi.fn();
    render(
      <TargetPanel
        {...baseProps}
        error="尚未配置翻译模型，请先在设置中添加可用模型"
        onOpenModelSettings={onOpenModelSettings}
      />,
    );

    // Switch to comparison view
    const toggleBtn = screen.getByRole('button', { name: 'translation:comparison.toggle' });
    fireEvent.click(toggleBtn);
    expect(screen.getByTestId('mock-comparison-view')).toBeInTheDocument();

    // Model settings CTA remains visible in comparison view
    const settingsBtn = screen.getByTestId('translation-open-model-settings');
    expect(settingsBtn).toBeInTheDocument();
    fireEvent.click(settingsBtn);
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
  });

  it('removes dead lastError / setLastError from translationStreamBridge', () => {
    const state = useTranslationStreamBridge.getState() as unknown as Record<string, unknown>;
    expect('lastError' in state).toBe(false);
    expect('setLastError' in (state.actions as Record<string, unknown>)).toBe(false);
  });
});
