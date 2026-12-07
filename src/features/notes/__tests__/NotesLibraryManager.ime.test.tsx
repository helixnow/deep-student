import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NotesLibraryManager } from '../NotesLibraryManager';

vi.mock('@/utils/notesApi', () => ({
  NotesAPI: {
    getPref: vi.fn(async () => null),
  },
}));

describe('NotesLibraryManager IME Escape & UI compliance', () => {
  const baseProps = {
    activeTab: 'export' as const,
    onTabChange: vi.fn(),
    exportTargetPath: '',
    onExportTargetPathChange: vi.fn(),
    onPickExportPath: vi.fn(),
    exportPathLoading: false,
    exporting: false,
    onConfirmExport: vi.fn(),
    importFilePath: '',
    onImportFilePathChange: vi.fn(),
    onPickImportFile: vi.fn(),
    importing: false,
    onConfirmImport: vi.fn(),
    importConflictStrategy: 'skip' as const,
    onImportConflictStrategyChange: vi.fn(),
    importProgress: null,
  };

  it('ignores capture-phase Escape during IME composition and within 80ms after compositionend, then closes on normal Escape', () => {
    let now = 50_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const onOpenChange = vi.fn();

    try {
      render(<NotesLibraryManager open onOpenChange={onOpenChange} {...baseProps} />);
      expect(screen.getByRole('region')).toBeInTheDocument();

      // Active IME composition Escape (keyCode 229 / isComposing) must NOT dismiss panel
      fireEvent.keyDown(document, { key: 'Escape', isComposing: true, keyCode: 229 });
      expect(onOpenChange).not.toHaveBeenCalled();

      // Escape within 80ms of compositionend (macOS 120Hz candidate cancel) must NOT dismiss panel
      fireEvent.compositionEnd(document);
      now += 24;
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onOpenChange).not.toHaveBeenCalled();

      // Normal Escape after 80ms dismisses panel
      now += 100;
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
