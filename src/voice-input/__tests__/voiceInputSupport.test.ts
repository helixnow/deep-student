import { describe, expect, it, vi } from 'vitest';

import { detectVoiceRecordingSupport, requestVoiceRecordingPermission } from '../support';

describe('voice input recording support detection', () => {
  it('requests access from the gesture without waiting for a stale Permissions query', async () => {
    const stop = vi.fn();
    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop }],
    } as unknown as MediaStream));
    const requesting = requestVoiceRecordingPermission({
      mediaDevices: { getUserMedia }, mediaRecorder: {},
      permissions: { query: async () => ({ state: 'prompt' }) },
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect((await requesting).permissionState).toBe('granted');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('prefers MediaRecorder when getUserMedia and MediaRecorder are available', async () => {
    const support = await detectVoiceRecordingSupport({
      isSecureContext: true,
      mediaDevices: {
        getUserMedia: async () => ({} as MediaStream),
      },
      mediaRecorder: {
        isTypeSupported: () => true,
      },
      audioContext: class {},
    });

    expect(support.canRecord).toBe(true);
    expect(support.recorderMode).toBe('media-recorder');
    expect(support.reasonCode).toBeNull();
  });

  it('falls back to pcm-wav recording when MediaRecorder is unavailable but Web Audio capture exists', async () => {
    const support = await detectVoiceRecordingSupport({
      isSecureContext: true,
      mediaDevices: {
        getUserMedia: async () => ({} as MediaStream),
      },
      mediaRecorder: null,
      audioContext: class {
        createScriptProcessor() {}
        createMediaStreamSource() {}
        createAnalyser() {}
      },
    });

    expect(support.canRecord).toBe(true);
    expect(support.recorderMode).toBe('pcm-wav');
    expect(support.reasonCode).toBeNull();
  });

  it('does not advertise pcm-wav fallback when the runtime lacks script-processor capture APIs', async () => {
    const support = await detectVoiceRecordingSupport({
      isSecureContext: true,
      mediaDevices: {
        getUserMedia: async () => ({} as MediaStream),
      },
      mediaRecorder: null,
      audioContext: class {},
    });

    expect(support.canRecord).toBe(false);
    expect(support.recorderMode).toBe('unavailable');
    expect(support.reasonCode).toBe('missing-recorder-backend');
  });

  it('surfaces a missing getUserMedia environment as unavailable', async () => {
    const support = await detectVoiceRecordingSupport({
      isSecureContext: true,
      mediaDevices: null,
      mediaRecorder: null,
      audioContext: class {},
    });

    expect(support.canRecord).toBe(false);
    expect(support.recorderMode).toBe('unavailable');
    expect(support.reasonCode).toBe('missing-get-user-media');
  });

  it('surfaces denied microphone permission distinctly from generic unsupported states', async () => {
    const support = await detectVoiceRecordingSupport({
      isSecureContext: true,
      mediaDevices: {
        getUserMedia: async () => ({} as MediaStream),
      },
      mediaRecorder: {
        isTypeSupported: () => true,
      },
      audioContext: class {},
      permissions: {
        query: async () => ({ state: 'denied' as const }),
      },
    });

    expect(support.permissionState).toBe('denied');
    expect(support.reasonCode).toBe('permission-denied');
  });
});
