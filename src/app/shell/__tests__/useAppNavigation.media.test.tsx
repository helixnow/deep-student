import React, { useEffect, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { resetCtInvokeHandlers, setCtInvokeHandlers } from '../../../../tests/ct/mocks/tauri-core-mock';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { CurrentView } from '@/types/navigation';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { openCardMediaSource } from '@/features/flashcards/library/cardMediaSource';
import {
  dispatchOpenMediaRef, PENDING_MEDIA_FOCUS_TTL_MS, takePendingMediaFocus,
} from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { MediaStudyView } from '@/features/learning-hub/apps/views/media/MediaStudyView';
import { mediaTranscriptApi } from '@/features/learning-hub/apps/views/media/mediaTranscriptApi';
import {
  MEDIA_STUDIO_FOCUS_SCOPE, useMediaStudioNavStore,
} from '@/features/media-studio/mediaStudioNavigation';
import { useAppNavigation } from '../useAppNavigation';

vi.mock('@/app/hooks/useUnifiedNavigation', () => ({ useUnifiedNavigation: () => ({}) }));
vi.mock('@/app/hooks/useShellNavigationEvents', () => ({ useShellNavigationEvents: () => ({}) }));
vi.mock('@/app/hooks/useCrossFeatureHandoffs', () => ({ useCrossFeatureHandoffs: vi.fn() }));
vi.mock('@/app/hooks/useViewScrollRestoration', () => ({ useViewScrollRestoration: vi.fn() }));
vi.mock('@/command-palette/hooks/useCommandEvents', () => ({ useCommandEvents: vi.fn(), COMMAND_EVENTS: {} }));
vi.mock('@/ui-plugins/official/shell/navigation', () => ({ resolveShellView: (view: string) => view }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/media-handout', () => ({ HandoutGenerateButton: () => null }));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({ useReferenceToChat: () => ({ referenceToChat: vi.fn() }) }));
vi.mock('@/features/chat/context/vfsRefApi', () => ({ uploadAttachmentBlob: vi.fn() }));

function Shell({ workbenchActive = false }: { workbenchActive?: boolean }) {
  const [currentView, setView] = useState<CurrentView>('flashcards');
  const currentViewRef = useRef<CurrentView>(currentView);
  useEffect(() => { currentViewRef.current = currentView; }, [currentView]);
  useAppNavigation({
    currentView, currentViewRef, workbenchActive,
    setCurrentView: (next) => {
      const view = typeof next === 'function' ? next(currentView) : next;
      dispatchAppEvent(APP_EVENTS.VIEW_SWITCHED, { from: currentView, to: view });
      setView(view);
    },
    viewEntriesRef: useRef([]), isSmallScreenRef: useRef(true), activeShell: undefined,
    t: ((key: string) => key) as TFunction,
  });
  return <output>{currentView}</output>;
}

function mountPlayer(focusScopeId?: string) {
  const { container } = render(
    <MediaStudyView kind="video" resourceId="file_class" src="blob:class" fileName="课.mp4"
      focusScopeId={focusScopeId} onError={vi.fn()} />,
  );
  return container.querySelector('video')!;
}

async function ready(player: HTMLVideoElement) {
  Object.defineProperty(player, 'duration', { configurable: true, value: 7200 });
  Object.defineProperty(player, 'readyState', { configurable: true, value: 4 });
  await act(async () => { fireEvent.loadedMetadata(player); });
}

async function settle(ms = 0) {
  await act(async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  setCtInvokeHandlers({ vfs_get_file: () => ({ status: 'active' }) });
  useMediaStudioNavStore.setState({ activeResourceId: null, openSeq: 0 });
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(mediaTranscriptApi, 'get').mockResolvedValue({ status: 'none', segments: [], progress: null });
  vi.spyOn(mediaTranscriptApi, 'getProgress').mockResolvedValue(null);
  vi.spyOn(mediaTranscriptApi, 'setProgress').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  resetCtInvokeHandlers();
  vi.clearAllMocks();
  takePendingMediaFocus(() => true, MEDIA_STUDIO_FOCUS_SCOPE);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('rejects a deleted file even if its player is still mounted and lets a restored file retry', async () => {
  const shell = render(<Shell />);
  const player = mountPlayer(MEDIA_STUDIO_FOCUS_SCOPE);
  await ready(player);
  useMediaStudioNavStore.getState().openStudy('file_class');
  setCtInvokeHandlers({ vfs_get_file: () => ({ status: 'deleted' }) });
  dispatchOpenMediaRef('file_class', 62);
  await settle();
  expect(shell.container.textContent).toBe('flashcards');
  expect(showGlobalNotification).toHaveBeenCalledWith('warning', 'mediaStudio:study.notFound');
  expect(player.currentTime).toBe(0);
  setCtInvokeHandlers({ vfs_get_file: () => ({ status: 'active' }) });
  dispatchOpenMediaRef('file_class', 71);
  await settle();
  expect(player.currentTime).toBe(71);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
});

it('does not revive a checked file after a manual switch in the studio', async () => {
  render(<Shell />);
  let allow!: (snapshot: unknown) => void;
  const slow = new Promise(resolve => { allow = resolve; });
  setCtInvokeHandlers({ vfs_get_file: () => slow });
  dispatchOpenMediaRef('file_class', 28);
  await settle();
  useMediaStudioNavStore.getState().openStudy('file_other');
  allow({ status: 'active' });
  await settle();
  expect(useMediaStudioNavStore.getState()).toMatchObject({ activeResourceId: 'file_other', openSeq: 1 });
  expect(takePendingMediaFocus(() => true, MEDIA_STUDIO_FOCUS_SCOPE)).toBeNull();
});

it('ignores a late read failure after manually changing courses', async () => {
  render(<Shell />);
  let reject!: (error: Error) => void;
  const slow = new Promise<never>((_, fail) => { reject = fail; });
  setCtInvokeHandlers({ vfs_get_file: () => slow });
  dispatchOpenMediaRef('file_class', 28);
  await settle();
  useMediaStudioNavStore.getState().openStudy('file_other');
  reject(new Error('disconnected'));
  await settle();
  expect(showGlobalNotification).not.toHaveBeenCalled();
});

it('binds the cold intent before another mounted library player can claim it', async () => {
  const shell = render(<Shell />);
  const library = mountPlayer();
  dispatchOpenMediaRef('file_class', 32);
  await ready(library);
  await settle(6000);
  expect(shell.container.textContent).toBe('media');
  expect(library.currentTime).toBe(0);
  const studio = mountPlayer(MEDIA_STUDIO_FOCUS_SCOPE);
  await ready(studio);
  expect(studio.currentTime).toBe(32);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
});

it('saves direct flashcard events beyond the retry window and uses the latest timestamp', async () => {
  render(<Shell />);
  openCardMediaSource('/file_class', 4);
  openCardMediaSource('/file_class', 3662);
  await settle(6000);
  expect(useMediaStudioNavStore.getState()).toMatchObject({ activeResourceId: 'file_class', openSeq: 1 });
  const studio = mountPlayer(MEDIA_STUDIO_FOCUS_SCOPE);
  await ready(studio);
  expect(studio.currentTime).toBe(3662);
});

it('cannot overwrite a second seek with an earlier retry when the same player becomes ready late', async () => {
  render(<Shell />);
  const studio = mountPlayer(MEDIA_STUDIO_FOCUS_SCOPE);
  openCardMediaSource('file_class', 4);
  await settle(200);
  openCardMediaSource('file_class', 17);
  await settle(60);
  await ready(studio);
  await settle(5200);
  expect(studio.currentTime).toBe(17);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
});

it('does not seek twice when metadata arrives between two retries', async () => {
  render(<Shell />);
  dispatchOpenMediaRef('file_class', 45);
  await settle(150);
  const studio = mountPlayer(MEDIA_STUDIO_FOCUS_SCOPE);
  await ready(studio);
  await settle(6000);
  expect(studio.currentTime).toBe(45);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
});

it.each(['back', 'hide', 'unmount', 'workbench', 'expired'])('invalidates a buffered seek on %s', async (reason) => {
  const shell = render(<Shell />);
  const studio = mountPlayer(MEDIA_STUDIO_FOCUS_SCOPE);
  dispatchOpenMediaRef('file_class', 7);
  await settle();
  act(() => {
    if (reason === 'back') {
      useMediaStudioNavStore.getState().closeStudy();
      useMediaStudioNavStore.getState().openStudy('file_class');
    }
    if (reason === 'hide') dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'flashcards' });
    if (reason === 'unmount') shell.unmount();
    if (reason === 'workbench') shell.rerender(<Shell workbenchActive />);
  });
  await settle(reason === 'expired' ? PENDING_MEDIA_FOCUS_TTL_MS + 1 : 6000);
  await ready(studio);
  expect(studio.currentTime).toBe(0);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
});

it('leaves the new view alone when navigation wins the race with the lazy import', async () => {
  const shell = render(<Shell />);
  act(() => {
    dispatchOpenMediaRef('file_class', 46);
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'chat-v2' });
  });
  await settle();
  expect(shell.container.textContent).toBe('chat-v2');
  expect(useMediaStudioNavStore.getState().activeResourceId).toBeNull();
  expect(takePendingMediaFocus(() => true)).toBeNull();
});
