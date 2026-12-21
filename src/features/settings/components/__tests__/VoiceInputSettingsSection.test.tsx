import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { VoiceInputSettingsSection } from '../VoiceInputSettingsSection';
import { formatShortcut } from '@/command-palette';

const {
  loadVoiceInputConfigMock,
  saveVoiceInputConfigMock,
  detectVoiceRecordingSupportMock,
  requestVoiceRecordingPermissionMock,
  loadVoiceInputHistoryMock,
  clearVoiceInputHistoryMock,
  copyMock,
  notifyMock,
} = vi.hoisted(() => ({
  loadVoiceInputConfigMock: vi.fn(),
  saveVoiceInputConfigMock: vi.fn(),
  detectVoiceRecordingSupportMock: vi.fn(),
  requestVoiceRecordingPermissionMock: vi.fn(),
  loadVoiceInputHistoryMock: vi.fn(),
  clearVoiceInputHistoryMock: vi.fn(),
  copyMock: vi.fn(),
  notifyMock: vi.fn(),
}));

vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: copyMock }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notifyMock }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (_key: string, options?: Record<string, unknown> | string) => {
      if (typeof options === 'string') {
        return options;
      }
      if (typeof options === 'object' && typeof options.defaultValue === 'string') {
        return options.defaultValue;
      }
      return _key;
    },
  }),
}));

vi.mock('@/voice-input/config', () => ({
  DEFAULT_VOICE_INPUT_CONFIG: {
    maxDurationMs: 60000,
    insertMode: 'replace-selection',
    hotkey: 'mod+shift+space',
    hotkeyMode: 'hold-to-talk',
  },
  loadVoiceInputConfig: loadVoiceInputConfigMock,
  saveVoiceInputConfig: saveVoiceInputConfigMock,
}));

vi.mock('@/voice-input/history', () => ({
  VOICE_INPUT_HISTORY_CHANGED_EVENT: 'voice-input-history-changed',
  loadVoiceInputHistory: loadVoiceInputHistoryMock,
  clearVoiceInputHistory: clearVoiceInputHistoryMock,
}));

vi.mock('@/voice-input/support', () => ({
  detectVoiceRecordingSupport: detectVoiceRecordingSupportMock,
  requestVoiceRecordingPermission: requestVoiceRecordingPermissionMock,
}));

describe('VoiceInputSettingsSection', () => {
  function prepareSettings() {
    vi.clearAllMocks();
    loadVoiceInputConfigMock.mockResolvedValue({
      maxDurationMs: 60000, insertMode: 'replace-selection',
      hotkey: 'mod+shift+space', hotkeyMode: 'hold-to-talk',
    });
    saveVoiceInputConfigMock.mockImplementation(async value => value);
    loadVoiceInputHistoryMock.mockResolvedValue([]);
    detectVoiceRecordingSupportMock.mockResolvedValue({
      canRecord: true, recorderMode: 'media-recorder', permissionState: 'prompt',
    });
  }

  it('labels the fields and lets Shift+Tab leave the shortcut without rebinding it', async () => {
    prepareSettings();
    render(<VoiceInputSettingsSection assignedModel={{ status: 'model-assignment-required' }} />);
    const field = await screen.findByRole('textbox', { name: 'Hotkey' });
    field.focus();
    expect(fireEvent.keyDown(field, { key: 'Tab', shiftKey: true })).toBe(true);
    expect(saveVoiceInputConfigMock).not.toHaveBeenCalled();
    expect(screen.getByRole('spinbutton', { name: 'Max Duration (ms)' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Dictation Vocabulary' })).toBeEnabled();
  });

  it('discards manual changes on Escape without persisting from the blur handler', async () => {
    prepareSettings();
    render(<VoiceInputSettingsSection assignedModel={{ status: 'model-assignment-required' }} />);
    const field = await screen.findByRole('textbox', { name: 'Hotkey' });
    field.focus();
    fireEvent.change(field, { target: { value: 'alt+space' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(saveVoiceInputConfigMock).not.toHaveBeenCalled();
    expect(field).toHaveValue(formatShortcut('mod+shift+space'));
  });

  it('keeps a denied decision visible even if Permissions.query still reports prompt', async () => {
    prepareSettings();
    requestVoiceRecordingPermissionMock.mockRejectedValueOnce(new Error('permission-denied'));
    render(<VoiceInputSettingsSection assignedModel={{ status: 'model-assignment-required' }} />);
    const request = await screen.findByRole('button', { name: 'Request microphone access' });
    await act(async () => { fireEvent.click(request); });
    expect(screen.getByRole('status')).toHaveTextContent(/denied/i);
    expect(request).toBeEnabled();
    expect(screen.queryByText('Ready to record')).not.toBeInTheDocument();
  });

  it('loads the form independently of slow permission probes and ignores stale history reads', async () => {
    prepareSettings();
    let finish!: (entries: unknown[]) => void;
    const slowRead = new Promise(resolve => { finish = resolve; });
    loadVoiceInputHistoryMock.mockReturnValueOnce(slowRead);
    detectVoiceRecordingSupportMock.mockReturnValue(new Promise(() => {}));
    render(<VoiceInputSettingsSection assignedModel={{ status: 'model-assignment-required' }} />);
    await act(async () => {});
    expect(screen.getByDisplayValue('60000')).toBeEnabled();
    const latest = { id: 'new', createdAt: '2026-01-02', text: 'latest' };
    loadVoiceInputHistoryMock.mockResolvedValue([latest]);
    await act(async () => { window.dispatchEvent(new CustomEvent('voice-input-history-changed')); });
    await act(async () => { finish([{ ...latest, id: 'old', text: 'stale' }]); });
    expect(screen.queryByText('stale')).not.toBeInTheDocument();
    expect(screen.getByText('latest')).toBeVisible();
    copyMock.mockResolvedValueOnce(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })); });
    expect(copyMock).toHaveBeenCalledWith('latest');
  });

  it('keeps load failures visible and allows a retry instead of saving defaults over a failed read', async () => {
    prepareSettings();
    loadVoiceInputConfigMock.mockRejectedValueOnce(new Error('offline'));
    render(<VoiceInputSettingsSection assignedModel={{ status: 'model-assignment-required' }} />);
    await act(async () => {});
    expect(screen.queryByDisplayValue('60000')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByDisplayValue('60000')).toBeEnabled();
    expect(saveVoiceInputConfigMock).not.toHaveBeenCalled();
  });

  it('loads behavior settings and shows the assigned ASR model summary', async () => {
    loadVoiceInputConfigMock.mockResolvedValue({
      maxDurationMs: 60000,
      insertMode: 'replace-selection',
      hotkey: 'mod+shift+space',
      hotkeyMode: 'hold-to-talk',
    });
    loadVoiceInputHistoryMock.mockResolvedValue([]);
    detectVoiceRecordingSupportMock.mockResolvedValue({
      canRecord: true,
      recorderMode: 'media-recorder',
      reasonCode: null,
      permissionState: 'granted',
    });

    render(
      <VoiceInputSettingsSection
        assignedModel={{
          status: 'ready',
          configId: 'voice-asr',
          providerId: 'siliconflow',
          providerLabel: 'SiliconFlow',
          model: 'TeleAI/TeleSpeechASR',
          modelLabel: 'SiliconFlow - TeleAI/TeleSpeechASR',
          disabled: false,
        }}
      />
    );

    expect(await screen.findByText('SiliconFlow - TeleAI/TeleSpeechASR')).toBeInTheDocument();
    expect(screen.getByDisplayValue(formatShortcut('mod+shift+space'))).toBeInTheDocument();
    expect(screen.queryByDisplayValue('mod+shift+space')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('TeleAI/TeleSpeechASR')).not.toBeInTheDocument();
  });

  it('persists updated hotkey and duration values without editing model selection in this tab', async () => {
    loadVoiceInputConfigMock.mockResolvedValue({
      maxDurationMs: 60000,
      insertMode: 'replace-selection',
      hotkey: 'mod+shift+space',
      hotkeyMode: 'hold-to-talk',
    });
    loadVoiceInputHistoryMock.mockResolvedValue([]);
    detectVoiceRecordingSupportMock.mockResolvedValue({
      canRecord: true,
      recorderMode: 'pcm-wav',
      reasonCode: null,
      permissionState: 'prompt',
    });
    // Saving the shortcut does not preselect the mode or populate the dictionary.
    // Return the actual production normalization of each submitted form.
    const { normalizeVoiceInputConfig } = await vi.importActual<typeof import('@/voice-input/config')>(
      '@/voice-input/config'
    );
    saveVoiceInputConfigMock.mockImplementation(async value => normalizeVoiceInputConfig(value));

    render(
      <VoiceInputSettingsSection
        assignedModel={{
          status: 'ready',
          configId: 'voice-asr',
          providerId: 'siliconflow',
          providerLabel: 'SiliconFlow',
          model: 'TeleAI/TeleSpeechASR',
          modelLabel: 'SiliconFlow - TeleAI/TeleSpeechASR',
          disabled: false,
        }}
      />
    );

    const hotkeyInput = await screen.findByDisplayValue(formatShortcut('mod+shift+space'));
    fireEvent.change(hotkeyInput, { target: { value: 'alt+space' } });
    fireEvent.blur(hotkeyInput);

    const durationInput = screen.getByDisplayValue('60000');
    fireEvent.change(durationInput, { target: { value: '90000' } });
    fireEvent.blur(durationInput);

    await waitFor(() => {
      expect(saveVoiceInputConfigMock).toHaveBeenCalledWith(
        expect.objectContaining({ hotkey: 'alt+space' })
      );
    });

    await waitFor(() => {
        expect(saveVoiceInputConfigMock).toHaveBeenCalledWith(
        expect.objectContaining({ maxDurationMs: 90000 })
      );
    });

    const toggleCard = screen.getByRole('radio', {
      name: /Tap once to start, tap once to stop/i,
    });
    expect(toggleCard).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggleCard);

    await waitFor(() => {
      expect(saveVoiceInputConfigMock).toHaveBeenCalledWith(
        expect.objectContaining({ hotkeyMode: 'toggle-to-record' })
      );
    });

    const dictionary = screen.getByPlaceholderText(/Photosynthesis/i);
    fireEvent.change(dictionary, { target: { value: 'DeepStudent\nAnki' } });
    fireEvent.blur(dictionary);

    await waitFor(() => {
      expect(saveVoiceInputConfigMock).toHaveBeenCalledWith(
        expect.objectContaining({ dictationVocabulary: ['DeepStudent', 'Anki'] })
      );
    });
  });

  it('lets users request microphone access from the voice input settings panel', async () => {
    loadVoiceInputConfigMock.mockResolvedValue({
      maxDurationMs: 60000,
      insertMode: 'replace-selection',
      hotkey: 'mod+shift+space',
      hotkeyMode: 'hold-to-talk',
    });
    loadVoiceInputHistoryMock.mockResolvedValue([]);
    detectVoiceRecordingSupportMock
      .mockResolvedValueOnce({
        canRecord: false,
        recorderMode: 'unavailable',
        reasonCode: 'permission-denied',
        permissionState: 'denied',
      })
      .mockResolvedValueOnce({
        canRecord: true,
        recorderMode: 'media-recorder',
        reasonCode: null,
        permissionState: 'granted',
      });
    requestVoiceRecordingPermissionMock.mockResolvedValue({
      canRecord: true,
      recorderMode: 'media-recorder',
      reasonCode: null,
      permissionState: 'granted',
    });

    render(
      <VoiceInputSettingsSection
        assignedModel={{
          status: 'ready',
          configId: 'voice-asr',
          providerId: 'siliconflow',
          providerLabel: 'SiliconFlow',
          model: 'TeleAI/TeleSpeechASR',
          modelLabel: 'SiliconFlow - TeleAI/TeleSpeechASR',
          disabled: false,
        }}
      />
    );

    const requestButton = await screen.findByRole('button', {
      name: 'Request microphone access',
    });
    fireEvent.click(requestButton);

    await waitFor(() => {
      expect(requestVoiceRecordingPermissionMock).toHaveBeenCalledTimes(1);
    });
  });

  it('offers a direct route to usage statistics from the voice input settings panel', async () => {
    loadVoiceInputConfigMock.mockResolvedValue({
      maxDurationMs: 60000,
      insertMode: 'replace-selection',
      hotkey: 'mod+shift+space',
      hotkeyMode: 'hold-to-talk',
    });
    loadVoiceInputHistoryMock.mockResolvedValue([
      {
        id: 'history-1',
        text: 'Recovered transcript',
        createdAt: '2026-05-08T10:00:00.000Z',
        providerId: 'siliconflow',
        model: 'TeleAI/TeleSpeechASR',
        durationMs: 1800,
      },
    ]);
    detectVoiceRecordingSupportMock.mockResolvedValue({
      canRecord: true,
      recorderMode: 'media-recorder',
      reasonCode: null,
      permissionState: 'granted',
    });
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

    render(
      <VoiceInputSettingsSection
        assignedModel={{
          status: 'ready',
          configId: 'voice-asr',
          providerId: 'siliconflow',
          providerLabel: 'SiliconFlow',
          model: 'TeleAI/TeleSpeechASR',
          modelLabel: 'SiliconFlow - TeleAI/TeleSpeechASR',
          disabled: false,
        }}
      />
    );

    const button = await screen.findByRole('button', {
      name: 'Open Usage Statistics',
    });
    fireEvent.click(button);

    expect(dispatchEventSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'SETTINGS_NAVIGATE_TAB',
        detail: { tab: 'statistics' },
      })
    );

    expect(await screen.findByText('Recovered transcript')).toBeInTheDocument();
  });

  it('can render in embedded mode without the outer section spacing while keeping the dictation heading', async () => {
    loadVoiceInputConfigMock.mockResolvedValue({
      maxDurationMs: 60000,
      insertMode: 'replace-selection',
      hotkey: 'mod+shift+space',
      hotkeyMode: 'hold-to-talk',
    });
    loadVoiceInputHistoryMock.mockResolvedValue([]);
    detectVoiceRecordingSupportMock.mockResolvedValue({
      canRecord: true,
      recorderMode: 'media-recorder',
      reasonCode: null,
      permissionState: 'granted',
    });

    const { container } = render(
      <VoiceInputSettingsSection
        embedded
        assignedModel={{
          status: 'ready',
          configId: 'voice-asr',
          providerId: 'siliconflow',
          providerLabel: 'SiliconFlow',
          model: 'TeleAI/TeleSpeechASR',
          modelLabel: 'SiliconFlow - TeleAI/TeleSpeechASR',
          disabled: false,
        }}
      />
    );

    const section = container.querySelector('section');
    expect(section?.className).not.toContain('mt-8');
    expect(await screen.findByText('Dictation')).toBeInTheDocument();
  });
});
