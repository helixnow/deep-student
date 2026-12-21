import { afterEach, describe, expect, it, vi } from 'vitest';

import { startBrowserVoiceRecording } from '../audio';
import { createVoiceInputController } from '../controller';
import { DEFAULT_VOICE_INPUT_CONFIG } from '../config';

function fakeCapture() {
  const stopTrack = vi.fn();
  const track = Object.assign(new EventTarget(), { stop: stopTrack });
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [track] }));
  const close = vi.fn(async () => {});
  const resume = vi.fn(async () => {});
  const cancelFrame = vi.fn();
  const start = vi.fn();
  const stop = vi.fn();
  const createProcessor = vi.fn();
  const processor = {
    connect: vi.fn(), disconnect: vi.fn(),
    onaudioprocess: null as ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null,
  };
  class Context {
    sampleRate = 16000;
    resume = resume;
    close = close;
    createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
    createAnalyser() { return { frequencyBinCount: 8, disconnect: vi.fn() }; }
    createGain() { return { gain: {}, connect: vi.fn(), disconnect: vi.fn() }; }
    createScriptProcessor() { createProcessor(); return processor; }
  }
  const recorders: Recorder[] = [];
  class Recorder extends EventTarget {
    state = 'inactive';
    mimeType = 'audio/webm';
    start() { start(); recorders.push(this); this.state = 'recording'; }
    stop() { stop(); this.state = 'inactive'; }
  }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal('AudioContext', Context);
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 7));
  vi.stubGlobal('cancelAnimationFrame', cancelFrame);
  return {
    stopTrack, close, resume, cancelFrame, start, stop, createProcessor, processor,
    track, getUserMedia, recorder: () => recorders[0]!,
  };
}

describe('voice recorder resource ownership', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('releases the microphone on stop even when the recorder has not flushed', async () => {
    const fake = fakeCapture();
    const session = await startBrowserVoiceRecording({ onLevel: vi.fn() });
    const finishing = session.stop();
    const released = fake.stopTrack.mock.calls.length;
    const data = new Blob(['abc'], { type: 'audio/webm' });
    fake.recorder().dispatchEvent(Object.assign(new Event('dataavailable'), { data }));
    fake.recorder().dispatchEvent(new Event('stop'));
    expect((await finishing)?.blob.size).toBe(3);
    expect(released).toBe(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(fake.cancelFrame).toHaveBeenCalledTimes(1);
  });

  it('releases the stream, meter and context even if stop throws', async () => {
    const fake = fakeCapture();
    fake.stop.mockImplementation(() => { throw new Error('cannot stop'); });
    const session = await startBrowserVoiceRecording({ onLevel: vi.fn() });
    await expect(session.stop()).rejects.toThrow();
    expect(fake.stopTrack).toHaveBeenCalledTimes(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(fake.cancelFrame).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a missing stop event when discarding a recording', async () => {
    const fake = fakeCapture();
    const session = await startBrowserVoiceRecording({ onLevel: vi.fn() });
    const cancelling = session.cancel();
    const released = fake.stopTrack.mock.calls.length;
    fake.recorder().dispatchEvent(new Event('stop'));
    await cancelling;
    expect(released).toBe(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('cleans up partial PCM initialization when MediaRecorder.start and fallback both fail', async () => {
    const fake = fakeCapture();
    fake.start.mockImplementation(() => { throw new Error('not supported'); });
    fake.createProcessor.mockImplementation(() => { throw new Error('processor failed'); });
    await expect(startBrowserVoiceRecording({ onLevel: vi.fn() })).rejects.toThrow();
    expect(fake.stopTrack).toHaveBeenCalledTimes(1);
    expect(fake.close).toHaveBeenCalled();
    expect(fake.cancelFrame).toHaveBeenCalled();
  });

  it('does not build a PCM graph after an abort during audio context resume', async () => {
    const fake = fakeCapture();
    const request = new AbortController();
    fake.resume.mockImplementation(async () => { request.abort(); });
    await expect(startBrowserVoiceRecording({
      onLevel: vi.fn(), signal: request.signal, pcmWav: true,
    })).rejects.toThrow('recording-cancelled');
    expect(fake.createProcessor).not.toHaveBeenCalled();
    expect(fake.stopTrack).toHaveBeenCalledTimes(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('cancels even when Web Audio never resolves resume()', async () => {
    const fake = fakeCapture();
    const request = new AbortController();
    fake.resume.mockImplementation(() => new Promise<void>(() => {
      queueMicrotask(() => request.abort());
    }));
    await expect(startBrowserVoiceRecording({
      onLevel: vi.fn(), signal: request.signal, pcmWav: true,
    })).rejects.toThrow('recording-cancelled');
    expect(fake.stopTrack).toHaveBeenCalledTimes(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('bounds a missing final event without leaving the microphone open', async () => {
    vi.useFakeTimers();
    const fake = fakeCapture();
    const session = await startBrowserVoiceRecording({ onLevel: vi.fn() });
    const finishing = expect(session.stop()).rejects.toThrow('recording-unavailable');
    expect(fake.stopTrack).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    await finishing;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not open a stream when microphone access has already been denied', async () => {
    const fake = fakeCapture();
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: fake.getUserMedia },
      permissions: { query: async () => ({ state: 'denied' }) },
    });
    await expect(startBrowserVoiceRecording({ onLevel: vi.fn() })).rejects.toThrow('permission-denied');
    expect(fake.getUserMedia).not.toHaveBeenCalled();
  });

  it('reports the actual PCM sample duration, excluding delayed stop and cleanup', async () => {
    vi.useFakeTimers();
    const fake = fakeCapture();
    const session = await startBrowserVoiceRecording({ onLevel: vi.fn(), pcmWav: true });
    fake.processor.onaudioprocess!({
      inputBuffer: { getChannelData: () => new Float32Array(1600).fill(0.25) },
    });
    vi.advanceTimersByTime(120030);
    const result = await session.stop();
    expect(result?.blob.size).toBe(44 + 1600 * 2);
    expect(result?.durationMs).toBe(100);
    expect(fake.processor.onaudioprocess).toBeNull();
    expect(fake.stopTrack).toHaveBeenCalledTimes(1);
  });

  it.each(['error', 'ended'])('returns the production controller to idle on %s', async type => {
    vi.useFakeTimers();
    const fake = fakeCapture();
    const show = vi.fn();
    const transcribeOnce = vi.fn();
    const controller = createVoiceInputController({
      config: {
        ...DEFAULT_VOICE_INPUT_CONFIG,
        assignedModel: { status: 'ready', providerId: 'mock', model: 'asr', configId: 'mock' },
      },
      notifications: { show },
      getProvider: () => ({ id: 'mock', transcribeOnce }),
      getActiveTarget: () => ({ id: 'chat', insertTranscript: vi.fn() }),
    });
    await controller.toggleRecording();
    (type === 'ended' ? fake.track : fake.recorder()).dispatchEvent(new Event(type));
    await Promise.resolve();
    expect(controller.getSnapshot().phase).toBe('idle');
    expect(show).toHaveBeenCalledWith('error', 'recording-unavailable');
    expect(fake.stopTrack).toHaveBeenCalledTimes(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(transcribeOnce).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
