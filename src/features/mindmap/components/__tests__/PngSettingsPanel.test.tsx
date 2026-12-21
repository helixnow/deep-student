import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LAYOUT_CONFIG } from '../../constants';
import { TreeLayoutEngine } from '../../layouts/mindmap/TreeLayoutEngine';
import { PngSettingsPanel, type PngPreviewSource } from '../shell/PngSettingsPanel';
import { rasterizeRichNodes } from '../../utils/rasterizeRichNodes';

vi.mock('../../utils/rasterizeRichNodes', () => ({ rasterizeRichNodes: vi.fn() }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, args?: { width?: number; height?: number }) =>
    args?.width ? [args.width, args.height].join('×') : key }),
}));

const root = { id: 'topic', text: '选定分支', children: [
  { id: 'one', text: '第一章', children: [] }, { id: 'two', text: '第二章', children: [] },
] };
const source: PngPreviewSource = {
  layoutId: 'tree', backgroundColor: '#fff',
  doc: {
    version: '1.0', meta: { createdAt: '2026-11-01' },
    root: { id: 'doc', text: '整图', children: [root] },
  },
  layout: {
    ...new TreeLayoutEngine().calculate(root, DEFAULT_LAYOUT_CONFIG, 'right'),
    root, styleId: 'default', direction: 'right', edgeType: 'bezier', config: DEFAULT_LAYOUT_CONFIG,
  },
};

describe('PNG scale and branch preview', () => {
  beforeEach(() => {
    vi.mocked(rasterizeRichNodes).mockReset();
    let seq = 0;
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:preview-' + ++seq);
      static revokeObjectURL = vi.fn();
    });
  });

  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('keeps preview and requested scale independent of display density', () => {
    vi.stubGlobal('devicePixelRatio', 3);
    const onConfirm = vi.fn();
    const { unmount } = render(<PngSettingsPanel source={source} onConfirm={onConfirm} />);
    const img = screen.getByRole('img');
    Object.defineProperties(img, { naturalWidth: { value: 512 }, naturalHeight: { value: 250 } });
    fireEvent.load(img);
    expect(screen.getByText('1024×500')).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: '3×' }));
    expect(screen.getByText('1536×750')).toBeVisible();
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('mm-png-confirm'));
    expect(onConfirm).toHaveBeenCalledWith({ byBranch: false, scale: 3 });
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');
  });

  it('pages over the focused root only and submits the split choice', () => {
    const onConfirm = vi.fn();
    render(<PngSettingsPanel source={source} onConfirm={onConfirm} />);
    expect(screen.getByRole('radio', { name: 'export.pngCurrent' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: 'export.pngBranches' }));
    expect(screen.getByRole('button', { name: 'export.pngPrevious' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'export.pngNextBranch' }));
    expect(screen.getByTitle('第二章')).toBeVisible();
    expect(screen.getByRole('button', { name: 'export.pngNextBranch' })).toBeDisabled();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId('mm-png-confirm'));
    expect(onConfirm).toHaveBeenCalledWith({ byBranch: true, scale: 2 });
  });

  it.each(['tall', 'wide'])('keeps a readable %s preview and navigates to both ends', direction => {
    render(<PngSettingsPanel source={source} onConfirm={vi.fn()} />);
    const image = screen.getByRole('img');
    const box = image.parentElement!;
    const tall = direction === 'tall';
    Object.defineProperties(box, {
      clientWidth: { value: 300 }, clientHeight: { value: 150 },
      scrollWidth: { value: tall ? 300 : 90300 }, scrollHeight: { value: tall ? 60150 : 150 },
    });
    Object.defineProperties(image, {
      naturalWidth: { value: tall ? 500 : 150000 },
      naturalHeight: { value: tall ? 150000 : 500 },
    });
    fireEvent.load(image);
    const offset = () => tall ? box.scrollTop : box.scrollLeft;
    expect(box).toHaveAttribute('data-crop', direction);
    expect(offset()).toBe(tall ? 30000 : 45000);
    fireEvent.click(screen.getByRole('button', { name: 'export.pngStart' }));
    expect(offset()).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'export.pngEnd' }));
    expect(offset()).toBe(tall ? 60000 : 90000);
    fireEvent.click(screen.getByRole('button', { name: 'export.pngMiddle' }));
    expect(offset()).toBe(tall ? 30000 : 45000);
    expect(screen.queryByRole('button', { name: 'export.pngFit' })).toBeNull();
  });

  const rich = { ...source, layout: { ...source.layout, root: { ...root, text: '周期 $T$' } } };

  it('uses measured images across pages and forwards the chosen resolution to export', async () => {
    const onConfirm = vi.fn();
    vi.mocked(rasterizeRichNodes).mockImplementation(async (_layout, _ids, scale, measure) => {
      measure?.('topic', 122.2);
      return new Map([['topic', 'data:image/png;base64,' + scale]]);
    });
    render(<PngSettingsPanel source={rich} onConfirm={onConfirm} />);
    expect(screen.getByRole('status')).toHaveTextContent('export.pngMeasuring');
    await screen.findByRole('img');
    fireEvent.click(screen.getByRole('radio', { name: 'export.pngBranches' }));
    fireEvent.click(screen.getByRole('button', { name: 'export.pngNextBranch' }));
    fireEvent.click(screen.getByRole('radio', { name: '1×' }));
    expect(rasterizeRichNodes).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('radio', { name: '3×' }));
    await screen.findByRole('img');
    expect(rasterizeRichNodes).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId('mm-png-confirm'));
    expect(onConfirm).toHaveBeenCalledWith({
      byBranch: true, scale: 3,
      prepared: { layout: rich.layout, sampleScale: 3, images: {
        nodeImages: new Map([['topic', 'data:image/png;base64,3']]), nodeHeights: { topic: 123 },
      } },
    });
  });

  it('continues the same in-flight preview after confirming and transfers cancellation to the export', async () => {
    let finish!: (result: Map<string, string>) => void;
    vi.mocked(rasterizeRichNodes).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const onConfirm = vi.fn();
    const panel = render(<PngSettingsPanel source={rich} onConfirm={onConfirm} />);
    await waitFor(() => expect(rasterizeRichNodes).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByTestId('mm-png-confirm'));
    panel.unmount();
    const [settings] = onConfirm.mock.calls[0];
    const isCancelled = vi.fn(() => false);
    const onPngProgress = vi.fn();
    const result = settings.takePreview(rich.layout, { format: 'png', isCancelled, onPngProgress });
    const [, , , , cancelled, progress] = vi.mocked(rasterizeRichNodes).mock.calls[0];
    expect(cancelled?.()).toBe(false);
    progress?.(1, 2);
    expect(onPngProgress).toHaveBeenCalledWith(1, 2, 'capture');
    const nodeImages = new Map([['topic', 'data:image/png;base64,AA==']]);
    finish(nodeImages);
    await expect(result).resolves.toMatchObject({ nodeImages });
    expect(rasterizeRichNodes).toHaveBeenCalledOnce();
    isCancelled.mockReturnValue(true);
    expect(cancelled?.()).toBe(true);
  });

  it('cancels capture when closed and does not publish incomplete images on error', async () => {
    vi.mocked(rasterizeRichNodes).mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new Error('Image unavailable'));
    const panel = render(<PngSettingsPanel source={rich} onConfirm={vi.fn()} />);
    await waitFor(() => expect(rasterizeRichNodes).toHaveBeenCalledOnce());
    const cancelled = vi.mocked(rasterizeRichNodes).mock.calls[0][4]!;
    panel.unmount();
    expect(cancelled()).toBe(true);
    const onConfirm = vi.fn();
    render(<PngSettingsPanel source={rich} onConfirm={onConfirm} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('export.pngPreviewError');
    fireEvent.click(screen.getByTestId('mm-png-confirm'));
    expect(onConfirm).toHaveBeenCalledWith({ byBranch: false, scale: 2 });
  });
});
