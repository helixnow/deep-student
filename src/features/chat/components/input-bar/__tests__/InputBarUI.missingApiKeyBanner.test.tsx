import path from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import zhChat from '@/locales/zh-CN/chatV2.json';
import enChat from '@/locales/en-US/chatV2.json';
import * as draftStorage from '@/shared/chat/composerDraftStorage';
import { APP_EVENTS, addAppEventListener } from '@/events/app';
import { consumePendingSettingsTab } from '@/utils/pendingSettingsTab';
import { globalSessionDraftLru } from '../composerDraftAndPaste';
import { InputBarUI } from '../InputBarUI';
import { InputBarV2 } from '../InputBarV2';
import { createDefaultPanelStates } from '../../../core/types/common';
import type { ChatStore } from '../../../core/types/store';

vi.mock('react-i18next', () => vi.importActual(
  path.resolve(process.cwd(), 'node_modules/react-i18next/dist/es/index.js'),
));

const language = createInstance();
await language.init({
  lng: 'zh-CN',
  fallbackLng: false,
  react: { bindI18nStore: 'added' },
  resources: { 'zh-CN': { chatV2: zhChat }, 'en-US': { chatV2: enChat } },
  interpolation: { escapeValue: false },
});

function ChatLanguage({ children }: React.PropsWithChildren) {
  return <I18nextProvider i18n={language}>{children}</I18nextProvider>;
}

const { invokeMock, showGlobalNotificationMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  showGlobalNotificationMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
  convertFileSrc: (src: string) => src,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

vi.mock('@/hooks/usePdfProcessingProgress', () => ({
  usePdfProcessingProgress: vi.fn(),
}));

vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({
    isDragging: false,
    dropZoneProps: {},
  }),
}));

vi.mock('@/components/layout/MobileLayoutContext', () => ({
  useMobileLayoutSafe: () => ({
    isMobile: false,
    isFullscreenContent: false,
  }),
}));

vi.mock('@/contexts/DialogControlContext', () => ({
  useDialogControl: () => ({
    availableMcpServers: [],
    selectedMcpServers: [],
    setSelectedMcpServers: vi.fn(),
  }),
}));

function renderInputBarUI(overrides: Partial<React.ComponentProps<typeof InputBarUI>> = {}) {
  return render(
    <InputBarUI
      inputValue=""
      canSend={true}
      canAbort={false}
      isStreaming={false}
      attachments={[]}
      panelStates={createDefaultPanelStates()}
      onInputChange={vi.fn()}
      onSend={vi.fn()}
      onAbort={vi.fn()}
      onAddAttachment={vi.fn()}
      onUpdateAttachment={vi.fn()}
      onRemoveAttachment={vi.fn()}
      onClearAttachments={vi.fn()}
      onSetPanelState={vi.fn()}
      placeholder="输入消息"
      {...overrides}
    />,
    { wrapper: ChatLanguage },
  );
}

function createMinimalChatStore() {
  return createStore<ChatStore>(() => ({
    sessionId: 'sess-u01',
    mode: 'chat',
    sessionStatus: 'idle',
    inputValue: '',
    attachments: [],
    panelStates: createDefaultPanelStates(),
    chatParams: {
      modelId: '',
      modelDisplayName: undefined,
      modelIdPinnedByUser: false,
      model2OverrideId: null,
      enableThinking: false,
      maxTokens: 8192,
      contextLimit: undefined,
      reasoningEffort: undefined,
      thinkingBudget: undefined,
    },
    messageOrder: [],
    messageMap: new Map(),
    blocks: new Map(),
    queuedMessages: [],
    activeSkillIds: [],
    skillStateJson: null,
    pendingContextRefs: [],
    pendingBlockingInteraction: null,
    permissionPreset: 'relaxed',
    permissionPresetSyncing: false,
    features: new Map(),
    contextUsageOverride: null,
    compactionInProgress: false,
    modelRetryTarget: null,
    setInputValue: vi.fn(),
    setChatParams: vi.fn(),
    activateSkill: vi.fn(),
    deactivateSkill: vi.fn(),
    addContextRef: vi.fn(),
    removeContextRef: vi.fn(),
    clearContextRefs: vi.fn(),
    setPermissionPreset: vi.fn(),
    setFeature: vi.fn(),
    setPanelState: vi.fn(),
    addAttachment: vi.fn(),
    updateAttachment: vi.fn(),
    removeAttachment: vi.fn(),
    clearAttachments: vi.fn(),
    sendMessage: vi.fn(),
    abortStream: vi.fn(),
    completeStream: vi.fn(),
    canSend: () => true,
    canAbort: () => false,
    setPendingParallelModelIds: vi.fn(),
    setModelRetryTarget: vi.fn(),
  } as unknown as ChatStore));
}

describe('U01 Chat missing API-key inline guidance banner', () => {
  beforeEach(async () => {
    await language.changeLanguage('zh-CN');
    invokeMock.mockReset();
    showGlobalNotificationMock.mockReset();
    consumePendingSettingsTab();
  });

  afterEach(() => {
    cleanup();
    consumePendingSettingsTab();
  });

  it('shows inline callout in zh-CN and opens Settings -> APIs directly when Configure AI Model is clicked', () => {
    const navTabs: string[] = [];
    const settingsTabs: string[] = [];
    const unsubNav = addAppEventListener(APP_EVENTS.NAVIGATE_TO_TAB, (d) => navTabs.push(d.tabName));
    const unsubSettings = addAppEventListener(APP_EVENTS.SETTINGS_NAVIGATE_TAB, (d) => settingsTabs.push(d.tab));

    try {
      renderInputBarUI({ missingApiKey: true, inputValue: '什么是微积分？' });

      const banner = screen.getByTestId('chat-missing-api-key-banner');
      expect(banner).toHaveTextContent('连接 AI 模型后即可开始对话');
      const cta = screen.getByTestId('chat-configure-api-key-btn');
      expect(cta).toHaveTextContent('配置 AI 模型');

      fireEvent.click(cta);

      expect(navTabs).toEqual(['settings']);
      expect(settingsTabs).toEqual(['apis']);
      expect(consumePendingSettingsTab()).toBe('apis');
    } finally {
      unsubNav();
      unsubSettings();
    }
  });

  it('keeps the configuration action in the queue row when a full banner would hide queued messages', () => {
    const onOpenApiSettings = vi.fn();
    renderInputBarUI({
      isStreaming: true, canAbort: true, queueEnabled: true, queueLength: 5,
      missingApiKey: true, inputValue: '下一条草稿', onOpenApiSettings,
    });
    const action = screen.getByRole('button', { name: '配置 AI 模型' });
    expect(screen.getByTestId('floating-preempt-bar')).toContainElement(action);
    expect(screen.queryByTestId('chat-missing-api-key-banner')).not.toBeInTheDocument();
    fireEvent.click(action);
    expect(onOpenApiSettings).toHaveBeenCalledOnce();
  });

  it('renders Configure AI Model CTA in en-US and intercepts Enter without losing draft or firing cryptic errors', async () => {
    await language.changeLanguage('en-US');

    const onSend = vi.fn();
    renderInputBarUI({
      missingApiKey: true,
      inputValue: 'Explain eigenvalues',
      onSend,
    });

    const banner = screen.getByTestId('chat-missing-api-key-banner');
    expect(banner).toHaveTextContent('Connect an AI model to start chatting.');
    expect(banner).toHaveAttribute('data-attention', 'false');
    const cta = screen.getByTestId('chat-configure-api-key-btn');
    expect(cta).toHaveTextContent('Configure AI Model');

    fireEvent.keyDown(screen.getByTestId('input-bar-v2-textarea'), {
      key: 'Enter',
      code: 'Enter',
    });

    expect(onSend).not.toHaveBeenCalled();
    expect(banner).toHaveAttribute('data-attention', 'true');
    expect(document.activeElement).toBe(cta);
    expect(showGlobalNotificationMock).toHaveBeenCalledWith(
      'info',
      expect.stringContaining('configure an AI model'),
    );
  });

  it.each([
    ['zh-CN', '无法保存粘贴的材料，请在刷新前复制备份。'],
    ['en-US', 'Could not save pasted material. Copy it before reloading.'],
  ])('warns in %s when a pasted excerpt cannot be persisted', async (locale, warning) => {
    await language.changeLanguage(locale);
    const sessionId = `paste-${locale}`;
    const write = vi.spyOn(draftStorage, 'writePastedContents').mockReturnValue(false);
    const save = vi.spyOn(globalSessionDraftLru, 'saveDraft');
    try {
      renderInputBarUI({ sessionId });
      fireEvent.paste(screen.getByTestId('input-bar-v2-textarea'), {
        clipboardData: { files: [], getData: () => 'line\n'.repeat(200) },
      });
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('warning', warning);
      const counts = () => [write.mock.calls.length, showGlobalNotificationMock.mock.calls.length, save.mock.calls.length];
      expect(counts()).toEqual([1, 1, 1]);
      for (let i = 0; i < 4; i++) {
        act(() => { language.addResourceBundle(locale, `other-${i}`, { title: 'Other' }); });
      }
      expect(counts()).toEqual([1, 1, 1]);
      await act(async () => { await language.changeLanguage(locale === 'zh-CN' ? 'en-US' : 'zh-CN'); });
      expect(counts()).toEqual([1, 1, 1]);
      fireEvent.paste(screen.getByTestId('input-bar-v2-textarea'), {
        clipboardData: { files: [], getData: () => 'new line\n'.repeat(200) },
      });
      expect(showGlobalNotificationMock).toHaveBeenLastCalledWith('warning', language.t('chatV2:inputBar.pasteSaveFailed'));
      expect(counts()).toEqual([2, 2, 2]);
    } finally {
      globalSessionDraftLru.deleteDraft(sessionId);
      save.mockRestore();
      write.mockRestore();
    }
  });

  it('InputBarV2 automatically shows the missing-API-key banner when no enabled chat models exist and hides it once configured', async () => {
    let configured = false;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_api_configurations') {
        return configured
          ? [{ id: 'cfg-1', name: 'DeepSeek', model: 'deepseek-chat', enabled: true }]
          : [{ id: 'builtin-sf', name: 'SiliconFlow', model: 'Qwen/Qwen3-8B', isBuiltin: true, enabled: false }];
      }
      if (cmd === 'get_model_assignments') return { model2_config_id: null };
      if (cmd === 'get_model_profiles') return [];
      return [];
    });

    const store = createMinimalChatStore();
    render(<InputBarV2 store={store} availableModels={[]} />, { wrapper: ChatLanguage });

    await waitFor(() => {
      expect(screen.getByTestId('chat-missing-api-key-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('chat-configure-api-key-btn')).toHaveTextContent('配置 AI 模型');

    // Once user configures a key in Settings, api_configurations_changed dismisses the banner
    configured = true;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('api_configurations_changed'));
    });

    await waitFor(() => {
      expect(screen.queryByTestId('chat-missing-api-key-banner')).not.toBeInTheDocument();
    });
  });
});
