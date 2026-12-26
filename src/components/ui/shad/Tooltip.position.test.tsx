import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Tooltip, TooltipContent, TooltipTrigger } from './Tooltip';

describe('Tooltip viewport placement', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('flips a top tooltip below its trigger when the top edge has no room', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      if (this.tagName === 'BUTTON') {
        return {
          x: 300,
          y: 10,
          top: 10,
          right: 340,
          bottom: 30,
          left: 300,
          width: 40,
          height: 20,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        width: 0,
        height: 0,
        toJSON: () => ({}),
      } as DOMRect;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function () {
      return this.getAttribute('role') === 'tooltip' ? 200 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function () {
      return this.getAttribute('role') === 'tooltip' ? 100 : 0;
    });

    render(
      <Tooltip>
        <TooltipTrigger asChild>
          <button type="button">Details</button>
        </TooltipTrigger>
        <TooltipContent side="top">Tooltip details</TooltipContent>
      </Tooltip>,
    );

    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Details' }));

    await waitFor(() => {
      const tooltip = screen.getByRole('tooltip');
      expect(tooltip).toHaveAttribute('data-side', 'bottom');
      expect(tooltip).toHaveStyle({ top: '38px', left: '220px', visibility: 'visible' });
    });
  });
});

describe('Tooltip anchor tracking', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('follows the live toolbar button on scroll and points to it after shifting and flipping', () => {
    const viewport = Object.assign(new EventTarget(), { width: 230, height: 330, offsetLeft: 150, offsetTop: 70 });
    vi.stubGlobal('visualViewport', viewport);
    render(
      <div data-testid="scroller">
        <Tooltip delayDuration={0}>
          <TooltipTrigger asChild><button>Format</button></TooltipTrigger>
          <TooltipContent>Change text formatting</TooltipContent>
        </Tooltip>
      </div>,
    );
    const trigger = screen.getByRole('button');
    let y = 180;
    trigger.getBoundingClientRect = () => new DOMRect(164, y, 40, 24);
    fireEvent.mouseEnter(trigger);
    const tip = screen.getByRole('tooltip');
    Object.defineProperties(tip, { offsetWidth: { value: 180 }, offsetHeight: { value: 60 } });
    fireEvent.resize(window);
    expect(tip).toHaveStyle({ left: '158px', top: '112px', transformOrigin: '26px bottom' });
    y = 95;
    fireEvent.scroll(screen.getByTestId('scroller'));
    expect(tip).toHaveAttribute('data-side', 'bottom');
    expect(tip).toHaveStyle({ left: '158px', top: '127px', transformOrigin: '26px top' });
    expect(tip.style.getPropertyValue('--tooltip-anchor')).toBe('26px');
    act(() => {
      viewport.offsetLeft = 52;
      viewport.dispatchEvent(new Event('scroll'));
    });
    expect(tip).toHaveStyle({ left: '94px', transformOrigin: '90px top' });
    expect(trigger).toHaveAttribute('aria-describedby', tip.id);
  });

  it('keeps a side hint pointed at the trigger on a short screen and respects closeOnScroll', () => {
    vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { width: 280, height: 180, offsetTop: 60 }));
    render(
      <Tooltip delayDuration={0}>
        <TooltipTrigger asChild><button>Next</button></TooltipTrigger>
        <TooltipContent side="right" closeOnScroll>Next result</TooltipContent>
      </Tooltip>,
    );
    const trigger = screen.getByRole('button');
    trigger.getBoundingClientRect = () => new DOMRect(200, 185, 40, 24);
    fireEvent.mouseEnter(trigger);
    const tip = screen.getByRole('tooltip');
    Object.defineProperties(tip, { offsetWidth: { value: 120 }, offsetHeight: { value: 110 } });
    fireEvent.resize(window);
    expect(tip).toHaveAttribute('data-side', 'left');
    expect(tip).toHaveStyle({ top: '122px', left: '72px', transformOrigin: 'right 75px' });
    expect(tip.style.getPropertyValue('--tooltip-anchor')).toBe('75px');
    fireEvent.scroll(window);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('uses a free perpendicular side in fullscreen and drops a clipped trigger without leaving listeners', () => {
    const viewport = Object.assign(new EventTarget(), { width: 320, height: 520 });
    vi.stubGlobal('visualViewport', viewport);
    const remove = vi.spyOn(viewport, 'removeEventListener');
    let visibility: IntersectionObserverCallback | undefined;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        if (!options) visibility = callback;
      }
      observe() {}
      disconnect() {}
    });
    render(
      <div data-testid="player">
        <Tooltip delayDuration={0}>
          <TooltipTrigger asChild><button>Speed</button></TooltipTrigger>
          <TooltipContent side="right">Choose playback speed</TooltipContent>
        </Tooltip>
      </div>,
    );
    const player = screen.getByTestId('player');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: player });
    try {
      const trigger = screen.getByRole('button');
      trigger.getBoundingClientRect = () => new DOMRect(140, 250, 40, 24);
      fireEvent.mouseEnter(trigger);
      const tip = screen.getByRole('tooltip');
      Object.defineProperties(tip, { offsetWidth: { value: 232 }, offsetHeight: { value: 52 } });
      fireEvent.resize(window);
      expect(tip.parentElement).toBe(player);
      expect(tip).toHaveAttribute('data-side', 'top');
      expect(tip).toHaveStyle({ left: '44px', top: '190px' });
      act(() => visibility!([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver));
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(trigger).not.toHaveAttribute('aria-describedby');
      expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function));
      expect(remove).toHaveBeenCalledWith('resize', expect.any(Function));
    } finally {
      Reflect.deleteProperty(document, 'fullscreenElement');
    }
  });
});
