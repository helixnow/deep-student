import { describe, expect, it, vi } from 'vitest';

import { createVoiceInputController } from '../controller';
import type { VoiceInputProvider, VoiceInputRuntimeConfig, VoiceInputTarget } from '../types';

const { appendVoiceInputHistoryEntryMock } = vi.hoisted(() => ({
  appendVoiceInputHistoryEntryMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../history', () => ({
  appendVoiceInputHistoryEntry: appendVoiceInputHistoryEntryMock,
}));

const defaultConfig: VoiceInputRuntimeConfig = {
  maxDurationMs: 60_000,
  insertMode: 'replace-selection',
  hotkey: 'mod+shift+space',
  hotkeyMode: 'hold-to-talk',
  assignedModel: {
    status: 'ready',
    configId: 'voice-asr',
    providerId: 'siliconflow',
    providerLabel: 'SiliconFlow',
    model: 'TeleAI/TeleSpeechASR',
    modelLabel: 'TeleAI/TeleSpeechASR',
  },
};

function createTarget(): VoiceInputTarget {
  return {
    id: 'chat-v2-input',
    insertTranscript: vi.fn().mockResolvedValue(true),
  };
}

function createProvider(result: { text: string }): VoiceInputProvider {
  return {
    id: 'siliconflow',
    transcribeOnce: vi.fn().mockResolvedValue({
      ...result,
      providerId: 'siliconflow',
      model: 'TeleAI/TeleSpeechASR',
    }),
  };
}

describe('voice input controller', () => {
  it.each(['stop', 'transcribe', 'reject'])(
    'discards a cancelled %s result and leaves a new recording alone', async stage => {
      const target = createTarget();
      const notifications = { show: vi.fn() };
      let finish!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const transcribeOnce = vi.fn(async () => {
        await gate;
        if (stage === 'reject') throw new Error('Network error');
        return { text: 'cancelled transcript', providerId: 'siliconflow', model: 'asr' };
      });
      const controller = createVoiceInputController({
        config: defaultConfig, notifications, getActiveTarget: () => target,
        getProvider: () => ({ id: 'siliconflow', transcribeOnce }),
        createRecorderSession: async () => ({
          cancel: vi.fn(),
          stop: async () => {
            if (stage === 'stop') await gate;
            return { blob: new Blob(['audio']), mimeType: 'audio/webm', durationMs: 500 };
          },
        }),
      });
      await controller.startHoldRecording();
      const stopping = controller.stopHoldRecording();
      await Promise.resolve();
      expect(controller.getSnapshot().phase).toBe('transcribing');
      controller.handleHotkeyKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }));
      await controller.toggleRecording();
      finish();
      await stopping;
      const phase = controller.getSnapshot().phase;
      await controller.cancelRecording();
      expect(transcribeOnce).toHaveBeenCalledTimes(stage === 'stop' ? 0 : 1);
      expect(phase).toBe('recording');
      expect(target.insertTranscript).not.toHaveBeenCalled();
      expect(appendVoiceInputHistoryEntryMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ text: 'cancelled transcript' })
      );
      expect(notifications.show).not.toHaveBeenCalled();
    }
  );

  it('lets a second toggle cancel pending microphone access', async () => {
    let grant!: () => void;
    const cancel = vi.fn();
    const controller = createVoiceInputController({
      config: defaultConfig, getActiveTarget: createTarget,
      getProvider: () => createProvider({ text: 'late' }),
      createRecorderSession: () => new Promise(resolve => {
        grant = () => resolve({ stop: vi.fn(), cancel });
      }),
    });
    const pending = controller.toggleRecording();
    await controller.toggleRecording();
    grant();
    await pending;
    const phase = controller.getSnapshot().phase;
    await controller.cancelRecording();
    expect(phase).toBe('idle');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a provider timeout from the capture duration limit', async () => {
    const target = createTarget();
    const show = vi.fn();
    const controller = createVoiceInputController({
      config: defaultConfig, notifications: { show }, getActiveTarget: () => target,
      getProvider: () => ({
        id: 'siliconflow',
        transcribeOnce: vi.fn().mockRejectedValue({ message: '{"code":"timeout"}' }),
      }),
    });
    await controller.applyTranscript({ blob: new Blob(['a']), mimeType: 'audio/webm', durationMs: 200 });
    expect(show).toHaveBeenCalledWith('error', 'network-failed');
    expect(target.insertTranscript).not.toHaveBeenCalled();
  });

  it.each(['permission', 'recording', 'stop'])(
    'keeps the original ASR settings if the assignment changes during %s',
    async phase => {
      const target = createTarget();
      const first = createProvider({ text: 'first' });
      const next = createProvider({ text: 'next' });
      const switchDuring = (step: string) => {
        if (phase !== step) return;
        controller.setConfig({
          ...defaultConfig,
          assignedModel: { status: 'ready', providerId: 'other', model: 'new', configId: 'other-asr' },
          language: 'en',
          prompt: 'second',
        });
      };
      const controller = createVoiceInputController({
        config: { ...defaultConfig, language: 'zh', prompt: 'first' },
        getActiveTarget: () => target,
        getProvider: id => id === 'siliconflow' ? first : next,
        createRecorderSession: async () => {
          switchDuring('permission');
          return {
            cancel: vi.fn(),
            stop: async () => {
              switchDuring('stop');
              return { blob: new Blob(['audio']), mimeType: 'audio/webm', durationMs: 800 };
            },
          };
        },
      });
      await controller.startHoldRecording();
      switchDuring('recording');
      await controller.stopHoldRecording();
      expect(first.transcribeOnce).toHaveBeenCalledWith(expect.objectContaining({
        providerId: 'siliconflow', configId: 'voice-asr', model: 'TeleAI/TeleSpeechASR',
        language: 'zh', prompt: 'first',
      }));
      expect(next.transcribeOnce).not.toHaveBeenCalled();
      await controller.startHoldRecording();
      await controller.stopHoldRecording();
      expect(next.transcribeOnce).toHaveBeenCalledWith(expect.objectContaining({
        providerId: 'other', configId: 'other-asr', model: 'new', language: 'en', prompt: 'second',
      }));
    }
  );

  it('lets Escape cancel microphone access and ignores stale results after starting again', async () => {
    let rejectFirst!: (reason: Error) => void;
    const first = new Promise<never>((_, reject) => { rejectFirst = reject; });
    const cancel = vi.fn();
    const notifications = { show: vi.fn() };
    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications,
      getProvider: () => createProvider({ text: 'ok' }),
      createRecorderSession: vi.fn().mockReturnValueOnce(first).mockResolvedValue({ stop: vi.fn(), cancel }),
    });
    const pending = controller.startHoldRecording();
    expect(controller.getSnapshot().awaitingMicrophone).toBe(true);
    controller.handleHotkeyKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(controller.getSnapshot().awaitingMicrophone).toBe(false);
    await controller.startHoldRecording();
    rejectFirst(new Error('permission denied'));
    await pending;
    expect(controller.getSnapshot().phase).toBe('recording');
    expect(notifications.show).not.toHaveBeenCalled();
    await controller.cancelRecording();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(['permission', 'recording', 'stop', 'transcription'])(
    'keeps the transcript available without writing into another target after switching during %s',
    async phase => {
      const first = createTarget();
      const next = createTarget(); // even a remount with the same target ID is a new owner
      let active = first;
      const notifications = { show: vi.fn() };
      const switchDuring = (step: string) => {
        if (phase === step) active = next;
      };
      const controller = createVoiceInputController({
        config: defaultConfig,
        notifications,
        getActiveTarget: () => active,
        getProvider: () => ({
          id: 'siliconflow',
          transcribeOnce: async () => {
            switchDuring('transcription');
            return { text: '出发地', providerId: 'siliconflow', model: 'asr' };
          },
        }),
        createRecorderSession: async () => {
          switchDuring('permission');
          return {
            cancel: vi.fn(),
            stop: async () => {
              switchDuring('stop');
              return { blob: new Blob(['audio']), mimeType: 'audio/webm', durationMs: 400 };
            },
          };
        },
      });
      await controller.startHoldRecording();
      switchDuring('recording');
      await controller.stopHoldRecording();
      expect(first.insertTranscript).not.toHaveBeenCalled();
      expect(next.insertTranscript).not.toHaveBeenCalled();
      expect(notifications.show).toHaveBeenCalledWith('info', 'target-changed', { transcript: '出发地' });
      expect(appendVoiceInputHistoryEntryMock).toHaveBeenCalledWith(expect.objectContaining({ text: '出发地' }));
      expect(controller.getSnapshot().phase).toBe('idle');
    }
  );

  it('inserts transcription into the active target without auto-send', async () => {
    const target = createTarget();
    const provider = createProvider({ text: '你好，世界' });
    const notifications = { show: vi.fn() };

    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications,
      getActiveTarget: () => target,
      getProvider: () => provider,
    });

    await controller.applyTranscript({
      blob: new Blob(['audio']),
      mimeType: 'audio/webm',
      durationMs: 1200,
    });

    expect(provider.transcribeOnce).toHaveBeenCalled();
    expect(target.insertTranscript).toHaveBeenCalledWith('你好，世界', 'replace-selection');
    expect(appendVoiceInputHistoryEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '你好，世界',
        providerId: 'siliconflow',
        model: 'TeleAI/TeleSpeechASR',
      })
    );
    expect(notifications.show).not.toHaveBeenCalled();
  });

  it('shows a warning and leaves the target untouched when transcript is empty', async () => {
    const target = createTarget();
    const provider = createProvider({ text: '   ' });
    const notifications = { show: vi.fn() };

    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications,
      getActiveTarget: () => target,
      getProvider: () => provider,
    });

    await controller.applyTranscript({
      blob: new Blob(['audio']),
      mimeType: 'audio/webm',
      durationMs: 800,
    });

    expect(target.insertTranscript).not.toHaveBeenCalled();
    expect(notifications.show).toHaveBeenCalledWith('warning', 'empty-transcript');
  });

  it('surfaces specific recording support failures instead of collapsing them into a generic transcription error', async () => {
    const notifications = { show: vi.fn() };
    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications,
      getActiveTarget: () => null,
      getProvider: () => createProvider({ text: '' }),
      createRecorderSession: vi.fn().mockRejectedValue(new Error('missing-get-user-media')),
    });

    await controller.toggleRecording();

    expect(notifications.show).toHaveBeenCalledWith('error', 'missing-get-user-media');
    expect(controller.getSnapshot().errorCode).toBe('missing-get-user-media');
  });

  it('blocks recording immediately and notifies when ASR model or provider is not ready', async () => {
    const createRecorderSession = vi.fn();
    const notifications = { show: vi.fn() };
    const unconfiguredController = createVoiceInputController({
      config: {
        ...defaultConfig,
        assignedModel: { status: 'model-assignment-required' },
      },
      notifications,
      getActiveTarget: () => createTarget(),
      getProvider: () => createProvider({ text: 'ok' }),
      createRecorderSession,
    });

    await unconfiguredController.toggleRecording();
    expect(createRecorderSession).not.toHaveBeenCalled();
    expect(notifications.show).toHaveBeenCalledWith('error', 'model-assignment-required');
    expect(unconfiguredController.getSnapshot().phase).toBe('idle');

    const noProviderNotifications = { show: vi.fn() };
    const noProviderController = createVoiceInputController({
      config: defaultConfig,
      notifications: noProviderNotifications,
      getActiveTarget: () => createTarget(),
      getProvider: () => null,
      createRecorderSession,
    });

    await noProviderController.toggleRecording();
    expect(createRecorderSession).not.toHaveBeenCalled();
    expect(noProviderNotifications.show).toHaveBeenCalledWith('error', 'provider-unavailable');
    expect(noProviderController.getSnapshot().phase).toBe('idle');
  });

  it('treats legacy behavior-only configs as missing a model assignment instead of crashing', async () => {
    const target = createTarget();
    const notifications = { show: vi.fn() };
    const controller = createVoiceInputController({
      config: {
        maxDurationMs: 60_000,
        insertMode: 'replace-selection',
        hotkey: 'mod+shift+space',
      } as VoiceInputRuntimeConfig,
      notifications,
      getActiveTarget: () => target,
      getProvider: () => null,
    });

    await controller.applyTranscript({
      blob: new Blob(['audio']),
      mimeType: 'audio/webm',
      durationMs: 400,
    });

    expect(notifications.show).toHaveBeenCalledWith('error', 'model-assignment-required');
    expect(target.insertTranscript).not.toHaveBeenCalled();
  });

  it.each(['Shift', 'Control', ' '])('stops hold recording on the first released key %s', async (key) => {
    const stop = vi.fn().mockResolvedValue(null);
    const controller = createVoiceInputController({
      config: defaultConfig, notifications: { show: vi.fn() },
      getActiveTarget: () => null, getProvider: () => createProvider({ text: '' }),
      createRecorderSession: vi.fn().mockResolvedValue({ stop, cancel: vi.fn() }),
    });
    controller.handleHotkeyKeyDown(new KeyboardEvent('keydown', { key: ' ', ctrlKey: true, shiftKey: true }));
    await vi.waitFor(() => expect(controller.getSnapshot().phase).toBe('recording'));
    controller.handleHotkeyKeyUp(new KeyboardEvent('keyup', { key }));
    controller.handleHotkeyKeyUp(new KeyboardEvent('keyup', { key: ' ' }));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('does not let the hold hotkey hijack an existing toggle recording session', async () => {
    const stop = vi.fn().mockResolvedValue(null);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications: { show: vi.fn() },
      getActiveTarget: () => null,
      getProvider: () => createProvider({ text: '' }),
      createRecorderSession: vi.fn().mockResolvedValue({
        stop,
        cancel,
      }),
    });

    await controller.toggleRecording();
    controller.handleHotkeyKeyDown(
      new KeyboardEvent('keydown', {
        key: ' ',
        ctrlKey: true,
        shiftKey: true,
      })
    );
    controller.handleHotkeyKeyUp(
      new KeyboardEvent('keyup', {
        key: ' ',
        ctrlKey: true,
        shiftKey: true,
      })
    );

    expect(stop).not.toHaveBeenCalled();
    await controller.cancelRecording();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels an in-progress recording when the window loses focus', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications: { show: vi.fn() },
      getActiveTarget: () => null,
      getProvider: () => createProvider({ text: '' }),
      createRecorderSession: vi.fn().mockResolvedValue({
        stop: vi.fn().mockResolvedValue(null),
        cancel,
      }),
    });

    await controller.toggleRecording();
    expect(controller.getSnapshot().phase).toBe('recording');

    controller.handleWindowBlur();

    await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe('idle');
  });

  it('cancelling during the permission wait invalidates a late recorder session (N08)', async () => {
    let resolveSession: ((session: { stop: unknown; cancel: unknown }) => void) | undefined;
    const lateCancel = vi.fn().mockResolvedValue(undefined);
    const createRecorderSession = vi
      .fn()
      .mockImplementation(
        () => new Promise((resolve) => { resolveSession = resolve; }),
      );
    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications: { show: vi.fn() },
      getActiveTarget: () => null,
      getProvider: () => createProvider({ text: '' }),
      createRecorderSession,
    });

    const startPromise = controller.toggleRecording();
    expect(createRecorderSession).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe('idle');

    // 权限等待期间取消：随后迟到的授权成功必须释放资源且不进入 recording
    await controller.cancelRecording();
    resolveSession!({ stop: vi.fn().mockResolvedValue(null), cancel: lateCancel });
    await startPromise;

    expect(controller.getSnapshot().phase).toBe('idle');
    expect(lateCancel).toHaveBeenCalledTimes(1);
  });

  it('releasing the hold key during the permission wait cancels the pending start (N08)', async () => {
    let resolveSession: ((session: { stop: unknown; cancel: unknown }) => void) | undefined;
    const lateCancel = vi.fn().mockResolvedValue(undefined);
    const createRecorderSession = vi
      .fn()
      .mockImplementation(
        () => new Promise((resolve) => { resolveSession = resolve; }),
      );
    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications: { show: vi.fn() },
      getActiveTarget: () => null,
      getProvider: () => createProvider({ text: '' }),
      createRecorderSession,
    });

    const startPromise = controller.startHoldRecording();
    expect(createRecorderSession).toHaveBeenCalledTimes(1);

    await controller.stopHoldRecording();
    resolveSession!({ stop: vi.fn().mockResolvedValue(null), cancel: lateCancel });
    await startPromise;

    expect(controller.getSnapshot().phase).toBe('idle');
    expect(lateCancel).toHaveBeenCalledTimes(1);
  });

  it('window blur during the permission wait cancels the pending start (N08)', async () => {
    let resolveSession: ((session: { stop: unknown; cancel: unknown }) => void) | undefined;
    const lateCancel = vi.fn().mockResolvedValue(undefined);
    const createRecorderSession = vi
      .fn()
      .mockImplementation(
        () => new Promise((resolve) => { resolveSession = resolve; }),
      );
    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications: { show: vi.fn() },
      getActiveTarget: () => null,
      getProvider: () => createProvider({ text: '' }),
      createRecorderSession,
    });

    const startPromise = controller.toggleRecording();
    controller.handleWindowBlur();
    resolveSession!({ stop: vi.fn().mockResolvedValue(null), cancel: lateCancel });
    await startPromise;

    expect(controller.getSnapshot().phase).toBe('idle');
    expect(lateCancel).toHaveBeenCalledTimes(1);
  });

  it('ignores the app-wide hotkey while the user is typing in an unrelated editable field', () => {
    const createRecorderSession = vi.fn();
    const ownedTextarea = document.createElement('textarea');
    const unrelatedInput = document.createElement('input');
    const target: VoiceInputTarget = {
      id: 'chat-v2-input',
      ownsNode: (node) => node === ownedTextarea,
      insertTranscript: vi.fn(),
    };
    const controller = createVoiceInputController({
      config: defaultConfig,
      notifications: { show: vi.fn() },
      getActiveTarget: () => target,
      getProvider: () => null,
      createRecorderSession,
    });
    const event = new KeyboardEvent('keydown', {
      key: ' ',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });

    Object.defineProperty(event, 'target', {
      configurable: true,
      value: unrelatedInput,
    });

    controller.handleHotkeyKeyDown(event);

    expect(createRecorderSession).not.toHaveBeenCalled();
    expect(controller.getSnapshot().phase).toBe('idle');
  });

  it('lets the configured hotkey behave like a toggle instead of hold-to-talk', async () => {
    const target = createTarget();
    const provider = createProvider({ text: 'toggle transcript' });
    const stop = vi.fn().mockResolvedValue({
      blob: new Blob(['audio']),
      mimeType: 'audio/webm',
      durationMs: 1500,
    });
    const controller = createVoiceInputController({
      config: {
        ...defaultConfig,
        hotkeyMode: 'toggle-to-record',
      },
      notifications: { show: vi.fn() },
      getActiveTarget: () => target,
      getProvider: () => provider,
      createRecorderSession: vi.fn().mockResolvedValue({
        stop,
        cancel: vi.fn().mockResolvedValue(undefined),
      }),
    });

    controller.handleHotkeyKeyDown(
      new KeyboardEvent('keydown', {
        key: ' ',
        ctrlKey: true,
        shiftKey: true,
      })
    );
    await Promise.resolve();
    expect(controller.getSnapshot().phase).toBe('recording');

    controller.handleHotkeyKeyUp(
      new KeyboardEvent('keyup', {
        key: ' ',
        ctrlKey: true,
        shiftKey: true,
      })
    );
    expect(stop).not.toHaveBeenCalled();

    controller.handleHotkeyKeyDown(
      new KeyboardEvent('keydown', {
        key: ' ',
        ctrlKey: true,
        shiftKey: true,
      })
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(target.insertTranscript).toHaveBeenCalledWith('toggle transcript', 'replace-selection');
  });
});
