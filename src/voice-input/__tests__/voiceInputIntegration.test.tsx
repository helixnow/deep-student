import React, { useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVoiceInputIntegration } from '../hooks';
import { loadVoiceInputRuntimeConfig } from '../runtimeConfig';
import { voiceInputProviderRegistry } from '../providerRegistry';

const { invoke, show, record, saveHistory, copy } = vi.hoisted(() => ({
  invoke: vi.fn(), show: vi.fn(), record: vi.fn(), saveHistory: vi.fn(), copy: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/utils/settingsApi', () => ({ getSetting: async () => null }));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: copy }));
vi.mock('../audio', () => ({ startBrowserVoiceRecording: record }));
vi.mock('../history', () => ({ appendVoiceInputHistoryEntry: saveHistory }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: show }));
vi.mock('@/command-palette/hooks/useCommandEvents', () => ({
  COMMAND_EVENTS: { CHAT_VOICE_INPUT: 'CHAT_VOICE_INPUT' },
}));

const t = ((key: string) => key) as TFunction;
const assigned = { voice_input_asr_model_config_id: 'asr' };
const apis = [{
  id: 'asr', model: 'whisper-1', name: 'Whisper', enabled: true,
  isAudioTranscription: true, providerType: 'mock',
}];
const transcript = { text: '听写', model: 'whisper-1', providerId: 'mock' };
const transcribeOnce = vi.fn();
const stop = vi.fn();
const cancel = vi.fn();
const session = { stop, cancel };

function Composer({ name, id = name, disabled }: { name: string; id?: string; disabled?: boolean }) {
  const [inputValue, onInputChange] = useState(name);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { inputToolSlot } = useVoiceInputIntegration({
    targetId: id, textareaRef, inputValue, onInputChange, disabled, t,
  });
  return (
    <div data-testid={name}>
      <textarea ref={textareaRef} aria-label={name} value={inputValue}
        onChange={event => onInputChange(event.target.value)} />
      {inputToolSlot}
    </div>
  );
}
const mic = (name: string) => screen.getByTestId(name).querySelector<HTMLButtonElement>('button[data-phase]')!;
const click = async (name: string) => {
  await act(async () => {
    mic(name).focus();
    fireEvent.click(mic(name));
  });
};

describe('production voice input integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    invoke.mockImplementation(async command => command === 'get_model_assignments' ? assigned : apis);
    voiceInputProviderRegistry.register({ id: 'mock', transcribeOnce });
    record.mockResolvedValue(session);
    cancel.mockResolvedValue(undefined);
    stop.mockResolvedValue({ blob: new Blob(['audio']), durationMs: 100, mimeType: 'audio/webm' });
    transcribeOnce.mockResolvedValue(transcript);
    saveHistory.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    [null, apis, 'model-assignment-required'],
    [{}, apis, 'model-assignment-required'],
    [assigned, null, 'model-config-missing'],
    [assigned, [null], 'model-config-missing'],
    [assigned, [{ ...apis[0], model: '' }], 'model-config-missing'],
    [assigned, [{ ...apis[0], enabled: false }], 'model-disabled'],
  ] as const)('resolves missing or malformed settings without throwing %#', async (assignment, configs, status) => {
    invoke.mockImplementation(async command => command === 'get_model_assignments' ? assignment : configs);
    expect((await loadVoiceInputRuntimeConfig()).assignedModel.status).toBe(status);
  });

  it.each(['other', 'same'])('binds a clicked microphone to its own composer (%s session)', async variant => {
    render(<><Composer name="A" /><Composer name="B" id={variant === 'other' ? 'B' : 'A'} /></>);
    await act(async () => {});
    const name = variant === 'other' ? 'B' : 'A';
    const other = name === 'B' ? 'A' : 'B';
    (screen.getByLabelText(name) as HTMLTextAreaElement).setSelectionRange(1, 1);
    screen.getByLabelText(other).focus();
    await click(name);
    await click(name);
    expect(screen.getByLabelText(name)).toHaveValue(name + '听写');
    expect(screen.getByLabelText(other)).toHaveValue(other);
    expect(transcribeOnce).toHaveBeenCalledTimes(1);
  });

  it('protects a reused chat textarea across session changes and offers a copy action', async () => {
    const view = render(<Composer name="A" />);
    await act(async () => {});
    await click('A');
    view.rerender(<Composer name="B" />);
    await click('B');
    expect(saveHistory).toHaveBeenCalledWith(expect.objectContaining({ text: '听写' }));
    expect(screen.getByLabelText('B')).toHaveValue('A');
    expect(show).toHaveBeenCalledWith('info', 'inputBar.voiceInput.targetChangedMessage',
      'inputBar.voiceInput.targetChangedTitle', expect.objectContaining({ action: expect.anything() }));
    expect(copy).not.toHaveBeenCalled();
    const action = show.mock.calls[0][3].action;
    copy.mockRejectedValueOnce(new Error('clipboard denied')).mockResolvedValueOnce(true);
    await action.onClick();
    expect(show).toHaveBeenLastCalledWith('error', 'settings:voice_input.history_copy_failed');
    await action.onClick();
    expect(copy).toHaveBeenLastCalledWith('听写');
    expect(show).toHaveBeenLastCalledWith('success', 'settings:voice_input.history_copy_success');
  });

  it('preserves the selection on failed recognition and inserts once after retry', async () => {
    render(<Composer name="AB" />);
    await act(async () => {});
    const field = screen.getByLabelText('AB') as HTMLTextAreaElement;
    field.setSelectionRange(1, 2);
    transcribeOnce.mockRejectedValueOnce({ message: '{"code":"network-failed"}' });
    await click('AB');
    await click('AB');
    expect(field).toHaveValue('AB');
    expect(saveHistory).not.toHaveBeenCalled();
    expect(mic('AB')).toHaveAttribute('data-error', 'network-failed');
    await click('AB');
    await click('AB');
    expect(field).toHaveValue('A听写');
    expect(saveHistory).toHaveBeenCalledTimes(1);
    expect(mic('AB')).not.toHaveAttribute('data-error');
  });

  it('ignores stale assignment responses after the user clears their ASR slot', async () => {
    let reply!: (value: typeof assigned) => void;
    const stale = new Promise(resolve => { reply = resolve; });
    invoke.mockImplementationOnce(() => stale);
    render(<Composer name="A" />);
    await act(async () => {});
    invoke.mockImplementation(async command => command === 'get_model_assignments' ? {} : apis);
    await act(async () => { window.dispatchEvent(new Event('model_assignments_changed')); });
    await act(async () => { reply(assigned); });
    await click('A');
    expect(record).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith('warning', 'inputBar.voiceInput.modelAssignmentRequiredMessage',
      'inputBar.voiceInput.modelAssignmentRequiredTitle', expect.anything());
  });

  it('drops a pending hold on pagehide, cancels a late grant and can retry', async () => {
    let grant!: () => void;
    record.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve(session); }));
    render(<Composer name="A" />);
    await act(async () => {});
    const field = screen.getByLabelText('A');
    field.focus();
    (field as HTMLTextAreaElement).setSelectionRange(1, 1);
    fireEvent.keyDown(field, { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true });
    expect(mic('A')).toHaveAttribute('aria-busy', 'true');
    fireEvent(window, new Event('pagehide'));
    await act(async () => { grant(); });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(transcribeOnce).not.toHaveBeenCalled();
    await click('A');
    await click('A');
    expect(field).toHaveValue('A听写');
  });

  it('does not let global shortcuts bypass a disabled composer or interrupt IME', async () => {
    render(<Composer name="A" disabled />);
    await act(async () => {});
    const field = screen.getByLabelText('A');
    field.focus();
    for (const isComposing of [true, false]) {
      fireEvent.keyDown(field, { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, isComposing });
      fireEvent.keyUp(field, { key: ' ', code: 'Space' });
    }
    expect(record).not.toHaveBeenCalled();
  });
});
