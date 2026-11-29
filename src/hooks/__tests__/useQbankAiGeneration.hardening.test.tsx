import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  formatQbankGenerationError,
  isUnconfiguredModelError,
} from '@/hooks/useQbankAiGeneration';
import { useQbankGenerationStore } from '@/stores/qbankGenerationStore';
import { debugLog } from '@/debug-panel/debugMasterSwitch';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mocks.notify,
}));
vi.mock('@/hooks/useBreakpoint', () => ({
  useIsMobile: () => false,
}));
vi.mock('@/hooks/useKeyboardHeight', () => ({
  useKeyboardHeight: () => 0,
  getLayoutViewportObscuredHeight: () => 0,
}));
vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));
vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    getApiConfigurations: vi.fn(async () => []),
  },
}));

import { AiQuestionGenerationPanel } from '@/components/AiQuestionGenerationPanel';

describe('useQbankAiGeneration & AiQuestionGenerationPanel unconfigured model hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useQbankGenerationStore.setState({ tasks: {} });
  });

  afterEach(() => {
    cleanup();
  });

  it('recognizes reversed Chinese and English unconfigured model errors', () => {
    expect(isUnconfiguredModelError('对话模型未配置')).toBe(true);
    expect(isUnconfiguredModelError('未配置对话模型')).toBe(true);
    expect(isUnconfiguredModelError('尚未配置对话或出题模型，请先前往设置添加可用模型')).toBe(true);
    expect(isUnconfiguredModelError('API Key 未配置')).toBe(true);
    expect(
      isUnconfiguredModelError('No chat or question generation model is configured yet. Please add a model in Settings first.'),
    ).toBe(true);
    expect(isUnconfiguredModelError('网络连接超时')).toBe(false);
  });

  it('renders Open Model Settings CTA and never logs [object Object] when backend rejects with structured 对话模型未配置 error', async () => {
    const errorSpy = vi.spyOn(debugLog, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(debugLog, 'warn').mockImplementation(() => {});

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'qbank_list_generation_tasks') return [];
      if (cmd === 'qbank_list_authoring_drafts') return [];
      if (cmd === 'qbank_get_stats') return { total_count: 0 };
      if (cmd === 'qbank_ai_generate_questions') {
        throw { error_type: 'Configuration', message: '对话模型未配置' };
      }
      return null;
    });

    try {
      render(
        <AiQuestionGenerationPanel
          open
          onOpenChange={vi.fn()}
          examId="exam-no-key"
          examName="线性代数"
        />,
      );

      // Provide a topic hint so context requirement is met
      const topicBox = await screen.findByRole('textbox', { name: '' }).catch(() => null);
      const textarea = topicBox ?? document.querySelector('textarea');
      expect(textarea).not.toBeNull();
      fireEvent.change(textarea!, { target: { value: '矩阵特征值与特征向量' } });

      // Click Start button
      const buttons = screen.getAllByRole('button');
      const startBtn = buttons.find((btn) =>
        (btn.textContent ?? '').includes('开始') || (btn.textContent ?? '').includes('aiGeneration.start') || (btn.textContent ?? '').includes('Start'),
      );
      expect(startBtn).toBeDefined();
      fireEvent.click(startBtn!);

      const banner = await screen.findByTestId('ai-generation-error-banner');
      expect(banner).toBeInTheDocument();

      const settingsBtn = await screen.findByTestId('ai-generation-open-model-settings');
      expect(settingsBtn).toBeInTheDocument();

      // Verify no [object Object] was passed to debugLog.error / debugLog.warn
      const loggedArgs = [...errorSpy.mock.calls, ...warnSpy.mock.calls].flat();
      for (const arg of loggedArgs) {
        expect(String(arg)).not.toContain('[object Object]');
      }

      // Structured error formats into learner-friendly guidance
      expect(formatQbankGenerationError({ error_type: 'Configuration', message: '对话模型未配置' })).not.toContain(
        '[object Object]',
      );
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
