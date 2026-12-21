import type { RecordedAudioPayload, VoiceRecorderSession } from './types';
import { detectVoiceRecordingSupport, mapGetUserMediaErrorCode } from './support';

const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/mpeg',
];

function resolveRecordingMimeType(): string {
  if (typeof MediaRecorder === 'undefined') {
    return '';
  }

  if (typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }

  return PREFERRED_MIME_TYPES.find((candidate) => MediaRecorder.isTypeSupported(candidate)) ?? '';
}

function createAudioContext(sampleRate?: number): AudioContext | null {
  const runtime = globalThis as typeof globalThis & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const AudioContextConstructor = runtime.AudioContext ?? runtime.webkitAudioContext;
  return AudioContextConstructor ? new AudioContextConstructor(sampleRate ? { sampleRate } : undefined) : null;
}

function startLevelMeter(options: {
  audioContext: AudioContext;
  stream: MediaStream;
  onLevel: (level: number) => void;
}) {
  const analyser = options.audioContext.createAnalyser();
  analyser.fftSize = 512;
  const source = options.audioContext.createMediaStreamSource(options.stream);
  source.connect(analyser);
  const data = new Uint8Array(analyser.frequencyBinCount);
  let animationFrame = 0;

  const tick = () => {
    analyser.getByteTimeDomainData(data);
    let total = 0;
    for (const value of data) {
      const normalized = (value - 128) / 128;
      total += normalized * normalized;
    }
    options.onLevel(Math.min(1, Math.sqrt(total / data.length) * 2.5));
    animationFrame = requestAnimationFrame(tick);
  };

  animationFrame = requestAnimationFrame(tick);

  return {
    source,
    stop: () => {
      cancelAnimationFrame(animationFrame);
      options.onLevel(0);
      try {
        source.disconnect();
        analyser.disconnect();
      } catch {
        // Ignore disconnect errors on partially initialized graphs.
      }
    },
  };
}

function mergeFloat32Chunks(chunks: Float32Array[]): Float32Array {
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function encodeMonoPcmWav(samples: Float32Array, sampleRate: number): Blob {
  const bytesPerSample = 2;
  const blockAlign = bytesPerSample;
  const buffer = new ArrayBuffer(44 + samples.length * bytesPerSample);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * bytesPerSample, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, samples.length * bytesPerSample, true);

  let offset = 44;
  for (const sample of samples) {
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += bytesPerSample;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

interface RecordingOptions {
  onLevel: (level: number) => void;
  onError?: () => void;
  pcmWav?: boolean;
  signal?: AbortSignal;
}

// MediaRecorder delivers its last encoded chunk asynchronously. A WebView
// can lose the stop event during device removal, so bound this wait.
function flushRecorder(recorder: MediaRecorder, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => settle(true);
    const failed = () => settle(false);
    const timer = window.setTimeout(failed, 5000);
    function settle(ok: boolean) {
      window.clearTimeout(timer);
      recorder.removeEventListener('stop', done);
      recorder.removeEventListener('error', failed);
      signal?.removeEventListener('abort', failed);
      if (ok) resolve();
      else reject(new Error('recording-unavailable'));
    }
    recorder.addEventListener('stop', done);
    recorder.addEventListener('error', failed);
    signal?.addEventListener('abort', failed, { once: true });
    try { recorder.stop(); } catch { failed(); }
  });
}

function createMediaRecorderVoiceSession(
  stream: MediaStream,
  options: RecordingOptions,
  release: () => void,
  interrupt: () => void,
): VoiceRecorderSession {
  const mimeType = resolveRecordingMimeType();
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks: BlobPart[] = [];
  let resolvedMimeType = mimeType || recorder.mimeType || '';
  let audioContext: AudioContext | null = null;
  let meter: ReturnType<typeof startLevelMeter> | null = null;
  let finished = false;

  recorder.addEventListener('dataavailable', (event) => {
    if (event.data?.type && !resolvedMimeType) resolvedMimeType = event.data.type;
    if (event.data?.size) chunks.push(event.data);
  });
  recorder.start();
  recorder.addEventListener('error', interrupt);
  recorder.addEventListener('stop', interrupt);
  const startedAt = Date.now();

  // The meter is optional. A suspended or unsupported Web Audio context must
  // not block MediaRecorder, especially after an asynchronous permission prompt.
  try {
    audioContext = createAudioContext();
    if (audioContext) {
      void audioContext.resume().catch(() => undefined);
      meter = startLevelMeter({ audioContext, stream, onLevel: options.onLevel });
    }
  } catch {
    void audioContext?.close().catch(() => undefined);
    audioContext = null;
  }

  const finish = async (discard: boolean): Promise<RecordedAudioPayload | null> => {
    if (finished) return null;
    finished = true;
    const durationMs = Date.now() - startedAt;
    recorder.removeEventListener('error', interrupt);
    recorder.removeEventListener('stop', interrupt);
    let flushed: Promise<void> | undefined;
    try {
      if (recorder.state !== 'inactive') {
        if (discard) recorder.stop();
        else flushed = flushRecorder(recorder, options.signal);
      }
    } finally {
      // Release the microphone before waiting for encoding to finish.
      release();
      meter?.stop();
      void audioContext?.close().catch(() => undefined);
    }
    await flushed;
    if (discard) return null;
    const finalMimeType = resolvedMimeType.trim() || 'audio/webm';
    const blob = new Blob(chunks, { type: finalMimeType });
    return blob.size ? { blob, mimeType: finalMimeType, durationMs } : null;
  };

  return {
    stop: () => finish(false),
    cancel: async () => { await finish(true); },
  };
}

async function createPcmFallbackVoiceSession(
  stream: MediaStream,
  options: RecordingOptions,
  release: () => void,
): Promise<VoiceRecorderSession> {
  const context = createAudioContext(options.pcmWav ? 16000 : undefined);
  if (!context) throw new Error('recording-unavailable');
  const samples: Float32Array[] = [];
  const sampleRate = context.sampleRate;
  let meter: ReturnType<typeof startLevelMeter> | undefined;
  let processor: ScriptProcessorNode | undefined;
  let muteGain: GainNode | undefined;
  let finished = false;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    release();
    if (processor) processor.onaudioprocess = null;
    meter?.stop();
    processor?.disconnect();
    muteGain?.disconnect();
    void context.close().catch(() => undefined);
  };

  // A suspended context may never resolve resume() in a backgrounded WebView.
  const { signal } = options;
  let abortResume: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      abortResume = () => reject(new Error('recording-cancelled'));
      signal?.addEventListener('abort', abortResume, { once: true });
      context.resume().then(resolve, reject);
    });
    if (signal?.aborted) throw new Error('recording-cancelled');
    meter = startLevelMeter({ audioContext: context, stream, onLevel: options.onLevel });
    processor = context.createScriptProcessor(4096, 1, 1);
    muteGain = context.createGain();
    muteGain.gain.value = 0;
    processor.onaudioprocess = (event) => {
      samples.push(new Float32Array(event.inputBuffer.getChannelData(0)));
    };
    meter.source.connect(processor);
    processor.connect(muteGain);
    muteGain.connect(context.destination);
  } catch {
    cleanup();
    throw new Error(signal?.aborted ? 'recording-cancelled' : 'recording-unavailable');
  } finally {
    if (abortResume) signal?.removeEventListener('abort', abortResume);
  }

  return {
    stop: async () => {
      if (finished) return null;
      cleanup();
      const pcm = mergeFloat32Chunks(samples);
      if (!pcm.length) return null;
      // DeepSeek limits the encoded audio to 120 s. Timer jitter and delayed
      // close() are not part of the audio. Trim a partial final buffer if needed.
      const audio = options.pcmWav ? pcm.subarray(0, sampleRate * 120) : pcm;
      return {
        blob: encodeMonoPcmWav(audio, sampleRate),
        mimeType: 'audio/wav',
        durationMs: Math.round(audio.length * 1000 / sampleRate),
      };
    },
    cancel: async () => cleanup(),
  };
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

export async function startBrowserVoiceRecording(options: RecordingOptions): Promise<VoiceRecorderSession> {
  const support = await detectVoiceRecordingSupport(options.pcmWav ? { mediaRecorder: null } : undefined);
  if (options.signal?.aborted) throw new Error('recording-cancelled');
  if (!support.canRecord) {
    throw new Error(support.reasonCode ?? 'recording-unavailable');
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    throw new Error(mapGetUserMediaErrorCode(error));
  }

  const tracks = stream.getTracks();
  let released = false;
  let session: VoiceRecorderSession | undefined;
  const release = () => {
    if (released) return;
    released = true;
    for (const track of tracks) {
      track.removeEventListener?.('ended', interrupt);
      track.stop();
    }
  };
  function interrupt() {
    if (released) return;
    release();
    void session?.cancel().catch(() => undefined);
    options.onError?.();
  }

  try {
    if (options.signal?.aborted) throw new Error('recording-cancelled');
    for (const track of tracks) track.addEventListener?.('ended', interrupt);
    if (support.recorderMode === 'media-recorder') {
      try {
        session = createMediaRecorderVoiceSession(stream, options, release, interrupt);
      } catch {
        if (!support.hasPcmFallback) throw new Error('recording-unavailable');
      }
    }
    session ??= await createPcmFallbackVoiceSession(stream, options, release);
    if (released || options.signal?.aborted) {
      await session.cancel();
      throw new Error('recording-cancelled');
    }
    return session;
  } catch (error) {
    release();
    throw error;
  }
}
