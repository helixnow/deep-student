import { describe, expect, it, vi } from 'vitest';
import { officeCopyName, saveOfficeCopy } from '../officePackageEdit';
import { emitDstuFolderChange } from '@/dstu/folderEvents';

const upload = vi.hoisted(() => vi.fn());
vi.mock('@/api/vfsFileApi', () => ({ vfsFileApi: { upload } }));
vi.mock('@/dstu/folderEvents', () => ({ emitDstuFolderChange: vi.fn() }));

describe('Office copy workflow', () => {
  it('uploads the native export as an independent document and announces its new id', async () => {
    const name = 'Data (edited).xlsx';
    upload.mockResolvedValueOnce({ file: { id: 'copy', fileName: name } });
    await expect(saveOfficeCopy('xlsx', name, 'exported')).resolves.toEqual({ id: 'copy', name });
    expect(upload).toHaveBeenCalledWith({
      name, base64Content: 'exported', fileType: 'document', duplicateMode: 'independent',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(emitDstuFolderChange).toHaveBeenCalledWith({
      kind: 'item-added', itemId: 'copy', itemType: 'file', folderId: null,
    });
  });

  it('keeps the user title and increments an existing edited suffix', () => {
    expect(officeCopyName('Budget 2026.xlsx', ' (edited).xlsx')).toBe('Budget 2026 (edited).xlsx');
    expect(officeCopyName('Budget (edited).xlsx', ' (edited).xlsx')).toBe('Budget (edited) 2.xlsx');
    expect(officeCopyName('论文（编辑副本） 2.docx', '（编辑副本）.docx')).toBe('论文（编辑副本） 3.docx');
  });
});
