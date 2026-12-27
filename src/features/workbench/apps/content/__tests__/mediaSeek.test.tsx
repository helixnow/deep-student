import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UnifiedAppPanelProps } from '@/features/learning-hub/apps/UnifiedAppPanel';
import { MediaStudyView } from '@/features/learning-hub/apps/views/media/MediaStudyView';
import { MEDIA_FOCUS_ACK_TIMEOUT_MS } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { mediaTranscriptApi } from '@/features/learning-hub/apps/views/media/mediaTranscriptApi';
import { MEDIA_STUDIO_FOCUS_SCOPE } from '@/features/media-studio/mediaStudioNavigation';
import { createContentWindowComponent } from '../ContentAppWindow';
import { CONTENT_APP_DEFINITIONS } from '../register';

const lesson = { kind: 'audio', fileName: 'lesson.mp3', src: 'blob:lesson', onError: vi.fn() } as const;
const resourceId = 'file_lecture';
const windowId = 'file-window';
const FileWindow = createContentWindowComponent('file');
const activate = CONTENT_APP_DEFINITIONS.find(def => def.typeId === 'file')!.onActivation!;

// Bypass resource loading, retaining the scope passed by the real workbench window.
vi.mock('@/features/learning-hub/apps/UnifiedAppPanel', () => ({
  default: ({ resourceId, isActive, focusScopeId }: UnifiedAppPanelProps) => (
    <MediaStudyView {...lesson} resourceId={resourceId} isActive={isActive} focusScopeId={focusScopeId} />
  ),
}));
vi.mock('../ResourceAppWorkspace', () => ({ ResourceAppWorkspace: () => null }));
vi.mock('@/features/media-handout', () => ({ HandoutGenerateButton: () => null }));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({ useReferenceToChat: () => ({ referenceToChat: vi.fn() }) }));
vi.mock('@/features/chat/context/vfsRefApi', () => ({ uploadAttachmentBlob: vi.fn() }));
vi.mock('@/features/workbench/core/workbenchBus', () => ({ workbenchBus: { isEnabled: () => false } }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false, media, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(mediaTranscriptApi, 'get').mockResolvedValue({ status: 'none', segments: [], progress: null });
  vi.spyOn(mediaTranscriptApi, 'getProgress').mockResolvedValue(null);
  vi.spyOn(mediaTranscriptApi, 'setProgress').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function ready(media: HTMLMediaElement) {
  Object.defineProperty(media, 'duration', { configurable: true, value: 78 });
  Object.defineProperty(media, 'readyState', { configurable: true, value: 4 });
  await act(async () => { fireEvent.loadedMetadata(media); });
}

it.each(['ready', 'loading', 'missing'])('routes seekMedia only to the %s file window when a study player is ready first', async state => {
  const { container } = render(<>
    <MediaStudyView {...lesson} resourceId={resourceId} focusScopeId={MEDIA_STUDIO_FOCUS_SCOPE} />
    {state !== 'missing' && <FileWindow windowId={windowId} instanceKey={resourceId} launchPayload={undefined}
      isActive isVisible onTitleChange={vi.fn()} requestClose={vi.fn()} />}
  </>);
  const [studio, file] = container.querySelectorAll('audio');
  await ready(studio);
  if (state === 'ready') await ready(file);
  const receipt = vi.fn();
  await act(async () => {
    void Promise.resolve(activate({
      windowId, instanceKey: resourceId, action: 'seekMedia', payload: { time: '00:42' },
    })).then(receipt);
  });
  if (state === 'loading') {
    expect.soft(receipt).not.toHaveBeenCalled();
    await ready(file);
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(MEDIA_FOCUS_ACK_TIMEOUT_MS); });
  expect.soft(studio.currentTime).toBe(0);
  expect.soft(receipt).toHaveBeenCalledTimes(1);
  if (state === 'missing') {
    expect.soft(receipt).toHaveBeenCalledWith(expect.objectContaining({ handled: false, code: 'ACTION_UNAVAILABLE' }));
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    return;
  }
  expect.soft(file.currentTime).toBe(42);
  expect.soft(receipt).toHaveBeenCalledWith({ handled: true, acknowledged: true });
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  expect(vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[0]).toBe(file);
});
