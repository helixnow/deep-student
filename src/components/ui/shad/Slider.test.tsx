import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Slider } from './Slider';

describe('Slider', () => {
  afterEach(() => cleanup());

  it('merges custom width via twMerge so w-40 overrides default w-full', () => {
    const { container } = render(
      <Slider className="shrink-0 w-40" value={[50]} min={0} max={100} aria-label="Volume" />,
    );
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain('w-40');
    expect(root.className).toContain('shrink-0');
    expect(root.className).not.toContain('w-full');
  });

  it('centers the 12px thumb with -6px offset and clamps out-of-range percentage to [0, 100]', () => {
    const { rerender } = render(
      <Slider value={[50]} min={0} max={100} aria-label="Volume" />,
    );
    const thumb = screen.getByRole('slider');
    expect(thumb.style.left).toBe('calc(50% - 6px)');

    rerender(<Slider value={[150]} min={0} max={100} aria-label="Volume" />);
    expect(screen.getByRole('slider').style.left).toBe('calc(100% - 6px)');

    rerender(<Slider value={[-20]} min={0} max={100} aria-label="Volume" />);
    expect(screen.getByRole('slider').style.left).toBe('calc(0% - 6px)');
  });
});
