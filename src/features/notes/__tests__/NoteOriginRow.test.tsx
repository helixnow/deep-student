import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import zhNotes from '@/locales/zh-CN/notes.json';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { NoteOriginRow } from '../components/NoteOriginRow';
import { serializeNoteOrigin, type NoteOrigin } from '../noteOrigin';

const { reveal } = vi.hoisted(() => ({ reveal: vi.fn() }));
vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: () => ({ anchors: { reveal } }) }));
vi.mock('@/dstu', () => ({ dstu: {}, updatedAtToVersionToken: vi.fn() }));

beforeAll(async () => {
  i18n.addResourceBundle('zh-CN', 'notes', zhNotes);
  await i18n.changeLanguage('zh-CN');
});
afterEach(cleanup);

function renderOrigin(origin: NoteOrigin) {
  const node = { metadata: { props: { _origin: serializeNoteOrigin(origin) } } };
  return render(<NoteOriginRow node={node} />);
}

it('keeps a filename and its PDF page separately readable', () => {
  const title = '深度学习课程讲义及参考文献_修订版-v3.pdf';
  renderOrigin({ kind: 'resource', resourceId: 'paper', title, page: 123 });
  const button = screen.getByRole('button', { name: '回到来源 · ' + title + ' · 第 123 页' });
  expect(button.querySelector('.notes-origin-location')?.textContent).toBe('第 123 页');
  expect(button.textContent).toContain(title);
});

it('retains distinct versions and extensions when the saved name exceeds the metadata limit', () => {
  const title = 'Research_'.repeat(12) + 'v31.pdf';
  renderOrigin({ kind: 'resource', resourceId: 'paper_31', title, page: 6 });
  const button = screen.getByRole('button', { name: /Research_.*….*v31\.pdf · 第 6 页/ });
  expect(button.textContent).toContain('v31.pdf');
});

it('uses the note heading instead of the internal block identifier', () => {
  const anchorUri = serializeSemanticAnchor({
    kind: 'note', resourceId: 'note_source', blockId: 'blk_existing', heading: '试验结果',
  });
  renderOrigin({ kind: 'resource', resourceId: 'note_source', title: '水文笔记', locator: 'block:blk_existing', anchorUri });
  expect(screen.getByRole('button', { name: '回到来源 · 水文笔记 · 试验结果' }).textContent).not.toContain('blk_');
});

it('discloses all disjoint ranges without navigating and still opens the exact selection', () => {
  const locator = 'C2:C4,C6,C8:C9,C23';
  const anchor = { kind: 'custom' as const, namespace: 'table', resourceId: 'file_csv', locator, params: { revision: '123' } };
  renderOrigin({
    kind: 'resource', resourceId: anchor.resourceId, title: 'ferry.csv', locator: 'cells:' + locator,
    anchorUri: serializeSemanticAnchor(anchor),
  });
  const summary = screen.getByText('C2:C4 … C23，共 4 段');
  expect(summary.closest('details')?.open).toBe(false);
  fireEvent.click(summary);
  expect(summary.closest('details')?.open).toBe(true);
  expect(screen.getByText('C2:C4, C6, C8:C9, C23')).toBeTruthy();
  expect(reveal).not.toHaveBeenCalled();
  reveal.mockResolvedValueOnce({ ok: true, outcome: 'opened-and-revealed' });
  fireEvent.click(screen.getByRole('button', { name: /ferry\.csv/ }));
  expect(reveal).toHaveBeenCalledWith(anchor, { splitIfClosed: true, pulse: true });
});
