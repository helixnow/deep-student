import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { VideoPlayer } from '../VideoPlayer';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

describe('VideoPlayer touch volume button first-tap expansion (no premature mute)', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    globalThis.ResizeObserver = class {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        this.cb(
          [{ target, contentRect: { width: 640, height: 360 } } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    };
  });

  const dispatchPointerDown = (target: Element, pointerType: 'touch' | 'mouse') => {
    const ev = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'pointerType', { value: pointerType });
    fireEvent(target, ev);
  };

  afterEach(() => {
    cleanup();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('expands volume slider on first touch tap (pointerdown -> focus -> click) without muting, and mutes on second tap', () => {
    const { container } = render(
      <VideoPlayer src="blob:video-demo" fileName="demo.mp4" onError={vi.fn()} />,
    );

    const video = container.querySelector('video') as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video.muted).toBe(false);

    const muteBtn = screen.getByRole('button', { name: '静音' });
    const volumeGroup = muteBtn.closest('[data-volume-open]') as HTMLElement;
    expect(volumeGroup.getAttribute('data-volume-open')).toBe('false');

    // First touch tap: browser fires pointerdown -> focus -> click in sequence
    dispatchPointerDown(muteBtn, 'touch');
    fireEvent.focus(muteBtn);
    // Focus from touch pointerdown must NOT prematurely set data-volume-open=true before click
    expect(volumeGroup.getAttribute('data-volume-open')).toBe('false');

    fireEvent.click(muteBtn);
    // After first touch click: slider opens, video is STILL NOT muted!
    expect(volumeGroup.getAttribute('data-volume-open')).toBe('true');
    expect(video.muted).toBe(false);

    // Second touch tap while slider is open: now toggles mute
    dispatchPointerDown(muteBtn, 'touch');
    fireEvent.click(muteBtn);
    expect(video.muted).toBe(true);
  });

  it('toggles mute immediately on desktop mouse click', () => {
    const { container } = render(
      <VideoPlayer src="blob:video-demo" fileName="demo.mp4" onError={vi.fn()} />,
    );

    const video = container.querySelector('video') as HTMLVideoElement;
    const muteBtn = screen.getByRole('button', { name: '静音' });

    dispatchPointerDown(muteBtn, 'mouse');
    fireEvent.click(muteBtn);
    expect(video.muted).toBe(true);
  });
});
