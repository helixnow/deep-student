import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AttachmentMeta } from '../../../core/types/common';
import { AttachmentPanelBody, type AttachmentPanelBodyProps } from '../AttachmentPanelBody';
import { AttachmentPreviewChips } from '../AttachmentPreviewChips';

// The default test translator omits the analysis and PDF namespaces.
vi.mock('react-i18next', async original => {
  const base = await original<typeof import('react-i18next')>();
  const { createInstance } = await import('i18next');
  const analysis = (await import('@/locales/zh-CN/analysis.json')).default;
  const pdf = (await import('@/locales/zh-CN/pdf.json')).default;
  const local = createInstance();
  await local.init({ lng: 'zh-CN', resources: { 'zh-CN': { analysis, pdf } } });
  const existing = base.useTranslation();
  const t = (key: string, options = {}) => /^(analysis|pdf):/.test(key)
    ? local.t(key, options) : existing.t(key, options);
  return { ...base, useTranslation: () => ({ ...existing, t }) };
});

function file(id: string, patch: Partial<AttachmentMeta> = {}): AttachmentMeta {
  return { id, name: '讲义.txt', type: 'document', mimeType: 'text/plain', size: 6, status: 'ready', ...patch };
}

function props(attachments: AttachmentMeta[], isMobile = false): AttachmentPanelBodyProps {
  return {
    attachments, isMobile, isMobileEnv: isMobile, pdfStatusMap: new Map(),
    formatModeList: modes => modes.join(', '),
    onPickFiles: vi.fn(), onOpenResourceLibrary: vi.fn(), onOpenCamera: vi.fn(), onClose: vi.fn(),
    onRetryAttachment: vi.fn(), onInjectModesChange: vi.fn(), onRemoveAttachment: vi.fn(), onClearAttachments: vi.fn(),
  };
}

describe('AttachmentPanelBody', () => {
  it.each([true, false])('identifies same-sized files by their library cues and removes by attachment ID (mobile %s)', async mobile => {
    const name = '国际课程与参考文献-SecondSemester-ResearchAssessment-v032.txt';
    const items = ['B-Physics', 'A-Physics'].map((fileCue, index) =>
      file('attachment-' + index, { name, fileCue, sourceId: 'file_' + index }));
    const panel = props(items, mobile);
    render(<AttachmentPanelBody {...panel} />);
    const user = userEvent.setup();
    const row = screen.getByRole('group', { name: 'A-Physics · ' + name });
    expect(row).toHaveTextContent('A-Physics');
    expect(row).toHaveTextContent(name);
    expect(row).toHaveTextContent('6 B');
    const remove = within(row).getByRole('button', { name: '移除 A-Physics · ' + name });
    if (mobile) await user.pointer([{ keys: '[TouchA]', target: remove }]);
    else {
      remove.focus();
      await user.keyboard('{Enter}');
    }
    expect(panel.onRemoveAttachment).toHaveBeenCalledExactlyOnceWith('attachment-1');
    expect(items.map(item => item.name)).toEqual([name, name]);
  });

  it('keeps readable chip and panel names in sync when old drafts repeat a cue or lack a title', () => {
    const files = [
      file('1', { fileCue: 'East' }), file('2', { fileCue: 'East' }),
      file('3', { name: 'file_legacyABC' }), file('4', { name: 'file_legacyDEF' }),
      file('5'), file('6'),
    ];
    const panel = props(files);
    render(<>
      <AttachmentPreviewChips attachments={files} onRemove={vi.fn()} />
      <AttachmentPanelBody {...panel} />
    </>);
    const labels = screen.getAllByRole('listitem').map(chip => chip.getAttribute('aria-label')!);
    expect(new Set(labels).size).toBe(files.length);
    labels.forEach((name, index) => {
      expect(name).not.toContain('file_legacy');
      const row = screen.getByRole('group', { name });
      fireEvent.click(within(row).getByRole('button', { name: '移除 ' + name }));
      expect(panel.onRemoveAttachment).toHaveBeenNthCalledWith(index + 1, files[index].id);
    });
  });

  it('names the actual retry, resume and mode targets while keeping the original attachment intact', () => {
    const pdf = { name: '期末.pdf', mimeType: 'application/pdf', injectModes: { pdf: ['text' as const] } };
    const first = file('first', { ...pdf, sourceId: 'file_first', fileCue: '25,125 B',
      processingStatus: { stage: 'cancelled', readyModes: ['text'] } });
    const second = file('second', { ...pdf, sourceId: 'file_second', fileCue: '24,750 B',
      processingStatus: { stage: 'completed_with_issues', readyModes: ['text'], error: '有 2 页 OCR 失败' } });
    const panel = props([first, second]);
    render(<AttachmentPanelBody {...panel} />);
    fireEvent.click(screen.getByRole('button', { name: '继续处理 PDF · 25,125 B · 期末.pdf' }));
    fireEvent.click(screen.getByRole('button', { name: '重试 24,750 B · 期末.pdf' }));
    expect(panel.onRetryAttachment).toHaveBeenNthCalledWith(1, first);
    expect(panel.onRetryAttachment).toHaveBeenNthCalledWith(2, second);
    const row = within(screen.getByRole('group', { name: '24,750 B · 期末.pdf' }));
    expect(row.getByRole('status')).toHaveTextContent('2 页识别失败');
    expect(row.getByRole('button', { name: '文本', pressed: true })).toBeDisabled();
    fireEvent.click(row.getByRole('button', { name: 'OCR', pressed: false }));
    expect(panel.onInjectModesChange).toHaveBeenCalledExactlyOnceWith('second', { pdf: ['text', 'ocr'] });
  });

  it('labels waiting and failed uploads, and does not count an upload phase for library PDFs', () => {
    const attachments = [
      file('pending', { status: 'pending' }),
      file('error', { status: 'error' }),
      file('local', { status: 'uploading', uploadStage: 'uploading', uploadProgress: 12 }),
      file('vfs-first', { status: 'processing', name: 'book.pdf', mimeType: 'application/pdf',
        processingStatus: { stage: 'page_rendering', currentPage: 1, totalPages: 10 } }),
    ];
    render(<AttachmentPanelBody {...props(attachments)} />);
    const pending = screen.getByRole('progressbar', { name: /#1 · 讲义/ });
    expect(pending).not.toHaveAttribute('aria-valuenow');
    expect(screen.getByRole('group', { name: '#2 · 讲义.txt' })).toHaveTextContent('失败');
    expect(screen.getByRole('progressbar', { name: /#3 · 讲义/ })).toHaveAttribute('aria-valuenow', '12');
    expect(screen.getByRole('progressbar', { name: /book.pdf/ })).toHaveAttribute('aria-valuenow', '10');
  });

  it('offers the same retry as the chip for a partially available image', () => {
    const photo = file('photo', { name: '图.png', type: 'image', mimeType: 'image/png', sourceId: 'file_img',
      injectModes: { image: ['image', 'ocr'] }, processingStatus: { stage: 'completed_with_issues', readyModes: ['image'] } });
    const panel = props([photo]);
    render(<AttachmentPanelBody {...panel} />);
    fireEvent.click(screen.getByRole('button', { name: '重试 图.png' }));
    expect(panel.onRetryAttachment).toHaveBeenCalledExactlyOnceWith(photo);
  });

  it('keeps the overall host percentage through a change of stage and a manual mode choice', () => {
    const pdf = file('from-picker', {
      name: 'Report.pdf', mimeType: 'application/pdf', status: 'processing', autoSelectPdfMode: true,
      processingStatus: { stage: 'page_rendering', currentPage: 100, totalPages: 100, percent: 5 },
    });
    const { rerender } = render(<AttachmentPanelBody {...props([pdf])} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '5');
    const ocr = file(pdf.id, {
      ...pdf, processingStatus: { stage: 'ocr_processing', currentPage: 2, totalPages: 10, percent: 31 },
    });
    rerender(<AttachmentPanelBody {...props([ocr])} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '31');
    rerender(<AttachmentPanelBody {...props([{ ...ocr, autoSelectPdfMode: false }])} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '31');
  });

  it('keeps keyboard focus on a safe neighbour without a second Enter deleting the next file', async () => {
    function Panel() {
      const [items, setItems] = React.useState(['North', 'Central', 'South'].map(id => file(id, { fileCue: id })));
      return <AttachmentPanelBody {...props(items)}
        onRemoveAttachment={id => setItems(all => all.filter(item => item.id !== id))}
        onClearAttachments={() => setItems([])}
      />;
    }
    render(<Panel />);
    const user = userEvent.setup();
    screen.getByRole('button', { name: /移除 North/ }).focus();
    await user.keyboard('{Enter}{Enter}');
    expect(screen.getByRole('group', { name: /Central/ })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: /移除 Central/ })).toHaveFocus();
    await user.tab();
    await user.keyboard(' ');
    expect(screen.getByRole('group', { name: /Central/ })).toHaveFocus();
    screen.getByRole('button', { name: '清空' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText(/暂无附件/)).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
  });
});
