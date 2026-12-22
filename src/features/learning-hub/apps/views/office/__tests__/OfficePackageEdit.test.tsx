import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasContentSaveHandler, isContentDirty, saveContentNow } from '@/shared/content/contentDirtyRegistry';
import { officeCopyName } from '../officePackageEdit';
import { useOfficePackageEdit } from '../useOfficePackageEdit';
import type { RichDocumentPreviewProps } from '../../RichDocumentPreview';

const upload = vi.hoisted(() => vi.fn());
vi.mock('@/api/vfsFileApi', () => ({ vfsFileApi: { upload } }));
vi.mock('@/dstu/folderEvents', () => ({ emitDstuFolderChange: vi.fn() }));
vi.mock('@/events/registry', () => ({ dispatchTypedEvent: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key === 'officeEditor.copyName' ? ' (edited).xlsx' : key }),
}));

const props: RichDocumentPreviewProps = {
  resourceId: 'workbook', fileName: 'Data.xlsx', base64Content: 'source',
  kind: 'xlsx', previewType: 'xlsx', showToolbar: true, zoomScale: 1, fontScale: 1,
  onZoomChange: vi.fn(), onFontChange: vi.fn(), onZoomReset: vi.fn(), onFontReset: vi.fn(),
};
const flush = () => saveContentNow('file', 'workbook');
const dirty = () => isContentDirty('file', 'workbook');
afterEach(() => { cleanup(); upload.mockReset(); });

describe('Office copy workflow', () => {
  it('does not register saves for read-only, embedded or native Word views', () => {
    for (const override of [{ readOnly: true }, { showToolbar: false }, { kind: 'docx' as const }]) {
      const { result, unmount } = renderHook(() => useOfficePackageEdit({ ...props, ...override }));
      expect(result.current.editSession).toBeUndefined();
      expect(hasContentSaveHandler('file', 'workbook')).toBe(false);
      unmount();
    }
  });

  it('shares one in-flight copy between Save and tab close, with a separate resource id', async () => {
    upload.mockResolvedValueOnce({ file: { id: 'copy', fileName: 'Data (edited).xlsx' } });
    const { result, unmount } = renderHook(() => useOfficePackageEdit(props));
    const prepare = vi.fn(async () => 'calculated');
    act(() => result.current.editSession!.onChange(prepare));
    expect(dirty()).toBe(true);
    await act(async () => {
      result.current.runSave();
      expect(await flush()).toBe(true);
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Data (edited).xlsx', base64Content: 'calculated', duplicateMode: 'independent',
    }));
    expect(result.current.copy?.id).toBe('copy');
    expect(result.current.content).toBe('calculated');
    expect(dirty()).toBe(false);
    unmount();
    expect(hasContentSaveHandler('file', 'workbook')).toBe(false);
  });

  it('preserves unconfirmed input on failed calculation or upload and allows a retry', async () => {
    upload.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ file: { id: 'copy', fileName: 'B.xlsx' } });
    const { result } = renderHook(() => useOfficePackageEdit(props));
    const prepare = vi.fn().mockRejectedValueOnce(new Error('engine unavailable')).mockResolvedValue('final');
    act(() => result.current.editSession!.onChange(prepare));
    await act(async () => { expect(await flush()).toBe(false); });
    expect(upload).not.toHaveBeenCalled();
    expect(dirty()).toBe(true);
    await act(async () => { expect(await flush()).toBe(false); });
    expect(dirty()).toBe(true);
    expect(result.current.content).toBe('source');
    await act(async () => { expect(await flush()).toBe(true); });
    expect(result.current.content).toBe('final');
    expect(dirty()).toBe(false);
  });

  it('cannot clear a newer draft when an earlier save finishes', async () => {
    upload.mockResolvedValueOnce({ file: { id: 'old', fileName: 'Old.xlsx' } });
    const { result } = renderHook(() => useOfficePackageEdit(props));
    act(() => result.current.editSession!.onChange(async () => 'first'));
    await act(async () => {
      const pending = flush();
      result.current.editSession!.onChange(async () => 'second');
      expect(await pending).toBe(false);
    });
    expect(dirty()).toBe(true);
    expect(result.current.copy).toBeUndefined();
  });

  it('keeps the user title and increments an existing edited suffix', () => {
    expect(officeCopyName('Budget 2026.xlsx', ' (edited).xlsx')).toBe('Budget 2026 (edited).xlsx');
    expect(officeCopyName('Budget (edited).xlsx', ' (edited).xlsx')).toBe('Budget (edited) 2.xlsx');
    expect(officeCopyName('论文（编辑副本） 2.docx', '（编辑副本）.docx')).toBe('论文（编辑副本） 3.docx');
  });
});
