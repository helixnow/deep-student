import { readFileSync } from 'node:fs';
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { parse } from 'postcss';
import { describe, expect, it, vi } from 'vitest';
import { previewToolbar as labels, file } from '@/locales/zh-CN/learningHub.json';
import { UnifiedPreviewToolbar, type UnifiedPreviewToolbarProps } from '../UnifiedPreviewToolbar';
import { FONT_MAX, FONT_MIN, ZOOM_MAX, ZOOM_MIN, ZOOM_PRESETS } from '../previewUtils';

function setup(overrides: Partial<UnifiedPreviewToolbarProps> = {}) {
  const props = {
    previewType: 'docx',
    zoomScale: 1.2,
    fontScale: 1.2,
    onZoomChange: vi.fn(),
    onZoomReset: vi.fn(),
    onFontChange: vi.fn(),
    onFontReset: vi.fn(),
    ...overrides,
  } satisfies UnifiedPreviewToolbarProps;
  const view = render(<UnifiedPreviewToolbar {...props} />);
  return {
    props,
    update: (changes: Partial<UnifiedPreviewToolbarProps>) =>
      view.rerender(<UnifiedPreviewToolbar {...props} {...changes} />),
  };
}

const button = (name: string) => screen.getByRole('button', { name });
const item = (name: string) => screen.getByRole('menuitem', { name });
const current = (template: string, value: string) => template.replace('{{value}}', value);

describe('UnifiedPreviewToolbar controls', () => {
  it('steps from an off-ladder zoom, respects limits and resets directly', () => {
    const { props, update } = setup({ previewType: 'image' });
    expect(screen.queryByRole('group', { name: labels.fontGroup })).toBeNull();
    fireEvent.click(button(labels.zoomOut));
    fireEvent.click(button(labels.zoomIn));
    expect(props.onZoomChange.mock.calls).toEqual([[1.1], [1.25]]);
    fireEvent.click(button(labels.resetZoom));
    expect(props.onZoomReset).toHaveBeenCalledOnce();
    update({ zoomScale: ZOOM_MIN });
    expect(button(labels.zoomOut)).toBeDisabled();
    update({ zoomScale: ZOOM_MAX });
    expect(button(labels.zoomIn)).toBeDisabled();
  });

  it('offers every zoom preset and selects the requested scale', () => {
    const { props } = setup();
    fireEvent.click(button(current(labels.currentZoom, '120%')));
    for (const preset of ZOOM_PRESETS) {
      expect(item(current(labels.zoomTo, `${preset * 100}%`))).toBeEnabled();
    }
    fireEvent.click(item(current(labels.zoomTo, '150%')));
    expect(props.onZoomChange).toHaveBeenCalledWith(1.5);
  });

  it.each([
    [labels.zoomOut, 1.1],
    [labels.zoomIn, 1.25],
  ] as const)('retains %s in the menu when the step buttons fold', (name, scale) => {
    const { props } = setup();
    fireEvent.click(button(current(labels.currentZoom, '120%')));
    fireEvent.click(item(name));
    expect(props.onZoomChange).toHaveBeenCalledWith(scale);
  });

  it.each([
    [labels.currentZoom, labels.resetZoom, labels.resetDefault, 'onZoomReset'],
    [labels.currentFont, labels.resetFont, labels.resetFont, 'onFontReset'],
  ] as const)('resets via %s and disables both actions at the default', (trigger, reset, action, callback) => {
    const { props, update } = setup({ previewType: 'xlsx' });
    expect(button(reset)).toHaveClass('modern-viewer-reset');
    fireEvent.click(button(current(trigger, '120%')));
    fireEvent.click(item(action));
    expect(props[callback]).toHaveBeenCalledOnce();
    update({ zoomScale: 1, fontScale: 1 });
    expect(button(reset)).toBeDisabled();
    fireEvent.click(button(current(trigger, '100%')));
    expect(item(action)).toBeDisabled();
    fireEvent.click(item(action));
    expect(props[callback]).toHaveBeenCalledOnce();
  });

  it('steps font size in tenths and disables the boundary buttons', () => {
    const { props, update } = setup();
    fireEvent.click(button(labels.fontDecrease));
    fireEvent.click(button(labels.fontIncrease));
    expect(props.onFontChange.mock.calls).toEqual([[1.1], [1.3]]);
    update({ fontScale: FONT_MIN });
    expect(button(labels.fontDecrease)).toBeDisabled();
    update({ fontScale: FONT_MAX });
    expect(button(labels.fontIncrease)).toBeDisabled();
  });

  it('keeps the font readout passive without a reset callback', () => {
    setup({ onFontReset: undefined });
    const group = within(screen.getByRole('group', { name: labels.fontGroup }));
    expect(group.getByText('120%')).toHaveAttribute('aria-live', 'polite');
    expect(group.queryByRole('button', { name: labels.resetFont })).toBeNull();
    expect(group.queryByRole('button', { name: current(labels.currentFont, '120%') })).toBeNull();
  });

  it('navigates from the first and last slide and reflects the thumbnail toggle', () => {
    const slideNav = { current: 0, total: 1234, navigateTo: vi.fn(), onToggleThumbnails: vi.fn() };
    const { update } = setup({ previewType: 'pptx', slideNav });
    expect(button(labels.prevSlide)).toBeDisabled();
    expect(button(labels.toggleThumbnails)).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button(labels.toggleThumbnails));
    expect(slideNav.onToggleThumbnails).toHaveBeenCalledOnce();
    fireEvent.click(button(labels.nextSlide));
    expect(slideNav.navigateTo).toHaveBeenCalledWith(1);
    update({ slideNav: { ...slideNav, current: 1233, thumbnailsOpen: true } });
    expect(button(labels.toggleThumbnails)).toHaveAttribute('aria-expanded', 'true');
    expect(button(labels.nextSlide)).toBeDisabled();
    expect(screen.getByText('1234 / 1234')).toHaveClass('modern-viewer-slide-compact', 'tabular-nums');
    fireEvent.click(button(labels.prevSlide));
    expect(slideNav.navigateTo).toHaveBeenLastCalledWith(1232);
  });

  it('keeps the same download button while busy and prevents a second request', () => {
    const onDownload = vi.fn();
    const { update } = setup({ onDownload });
    const download = button(file.saveToDevice);
    fireEvent.click(download);
    update({ isDownloading: true });
    expect(button(file.saveToDevice)).toBe(download);
    expect(download).toBeDisabled();
    fireEvent.click(download);
    expect(onDownload).toHaveBeenCalledOnce();
  });

  it.each(['text', 'other'] as const)('renders nothing for %s', previewType => {
    setup({ previewType });
    expect(screen.queryByRole('toolbar')).toBeNull();
  });
});

describe('UnifiedPreviewToolbar layout', () => {
  const css = parse(readFileSync('src/shared/styles/app.css', 'utf8'));

  it('only queries descendants of the toolbar, including its inner layout', () => {
    setup();
    const toolbar = screen.getByRole('toolbar');
    const inner = toolbar.querySelector('.modern-viewer-toolbar-inner');
    const targets: Element[] = [];
    css.walkAtRules('container', query => {
      if (!query.params.startsWith('viewer-toolbar ')) return;
      query.walkRules(rule => {
        expect(toolbar.matches(rule.selector)).toBe(false);
        targets.push(...toolbar.querySelectorAll(rule.selector));
      });
    });
    expect(targets).toContain(inner);
  });

  it('applies both coarse-pointer minimums to every button, including both triggers', () => {
    setup({ onDownload: vi.fn() });
    const targets = new Set<Element>();
    css.walkAtRules('media', query => {
      if (query.params !== '(pointer: coarse)') return;
      query.walkRules(rule => {
        const sizes = new Set<string>();
        rule.walkDecls(/^min-(width|height)$/, ({ prop, value }) => {
          if (value.endsWith('px') && parseFloat(value) >= 44) sizes.add(prop);
        });
        if (sizes.size === 2) document.querySelectorAll(rule.selector).forEach(el => targets.add(el));
      });
    });
    expect(document.querySelectorAll('.modern-viewer-zoom-trigger')).toHaveLength(2);
    for (const control of screen.getAllByRole('button')) expect(targets.has(control)).toBe(true);
  });

  it('requests a 16px viewport collision margin on both toolbar menus', () => {
    const source = readFileSync('src/features/learning-hub/apps/views/UnifiedPreviewToolbar.tsx', 'utf8');
    expect(source.match(/<AppMenuContent[^>]*collisionPadding=\{16\}/g)).toHaveLength(2);
  });
});
