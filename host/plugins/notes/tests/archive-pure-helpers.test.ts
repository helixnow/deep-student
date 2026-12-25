// Focused unit tests for the archive helper modules under `repository/archive/`.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { cleanupRolledBackImportFiles } from '../repository/archive/archive-io.ts';
import {
  buildExternalAssetIndex,
  computeMarkdownCodeSpans,
  normalizeArchiveRelativeTarget,
  planUnifiedZipAssets,
  rewriteExternalMarkdownAssets,
  shouldReportProgress,
} from '../repository/archive/asset-rewrite.ts';
import {
  buildFolderPathsFlat,
  extractLegacyPreferenceFolderHints,
  hasNonEmptyFolderPref,
  mergeFolderPref,
  remapPreferenceIds,
} from '../repository/archive/folder-preferences.ts';
import { inferWhitelistedVfsImageExt } from '../repository/archive/markdown-export.ts';
import {
  deriveArchiveEntryFolderPath,
  isImportableMarkdownEntry,
  isIncomingNotNewer,
  isSkippedArchiveSystemEntry,
  parseMarkdownExport,
  resolveImportedMarkdownTitleAndBody,
} from '../repository/archive/markdown-import.ts';
import {
  ATTACHMENT_RATIO_FLOOR_BYTES,
  AttachmentBudget,
  crc32Of,
  entriesOf,
  isZipSymlinkEntry,
  MAX_ATTACHMENT_COMPRESSION_RATIO,
  TextInflationBudget,
  type ArchiveEntry,
} from '../repository/archive/zip-security.ts';
import {
  collectArchiveReferencedAssets,
  NotesExporterError,
  type ExportNote,
} from '../repository/export-common.ts';
import { setNotesLocalRuntime } from '../src/local-runtime.ts';
import { nodeNotesLocalRuntime } from '../src/local-runtime.node.ts';

function memoryEntry(name: string, payload: Uint8Array, compressedSize = payload.byteLength): ArchiveEntry {
  return {
    name,
    size: payload.byteLength,
    compressedSize,
    crc32: crc32Of(payload),
    bytes: async (limit, overflow) => {
      if (payload.byteLength > limit) {
        throw new NotesExporterError('validation', overflow);
      }
      return payload;
    },
  };
}

describe('archive/zip-security pure guards', () => {
  it('computes standard IEEE CRC32 checksums', () => {
    expect(crc32Of(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32Of(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('detects POSIX symlink modes and rejects symlink entries & entry count overflows', async () => {
    expect(isZipSymlinkEntry({ unixPermissions: 0o120777 })).toBe(true);
    expect(isZipSymlinkEntry({ unixPermissions: 0o100644 })).toBe(false);
    expect(isZipSymlinkEntry({ unixPermissions: 0o040755 })).toBe(false);
    expect(isZipSymlinkEntry({ unixPermissions: null })).toBe(false);

    const zip = new JSZip();
    zip.file('a.md', 'hello');
    zip.file('b.md', 'world');
    expect(() => entriesOf(zip, 1)).toThrow('Archive exceeds maximum entry count limit (1)');

    const symlinkZip = new JSZip();
    symlinkZip.file('evil', '/etc/passwd', { unixPermissions: 0o120777 });
    expect(() => entriesOf(symlinkZip, 10)).toThrow('Archive contains symbolic link entry: evil');
  });

  it('enforces AttachmentBudget compression ratio, floor allowance, entry cap, and total cap', async () => {
    const budget = new AttachmentBudget({ entryBytes: 5 * 1024 * 1024, totalBytes: 6 * 1024 * 1024 });

    // Small highly-compressed asset under 1 MiB floor stays allowed despite high ratio
    const smallPayload = new Uint8Array(512 * 1024);
    const readSmall = await budget.read(memoryEntry('assets/blank.png', smallPayload, 100));
    expect(readSmall.byteLength).toBe(smallPayload.byteLength);

    // Payload exceeding ratio limit (compressedSize * 200) and above 1 MiB floor is rejected
    const bombBytes = new Uint8Array(ATTACHMENT_RATIO_FLOOR_BYTES + 1024);
    await expect(budget.read(memoryEntry('assets/bomb.bin', bombBytes, 100)))
      .rejects.toThrow('Archive attachment exceeds size limit: assets/bomb.bin');

    // Enforce cumulative totalBytes across entries
    const bigBudget = new AttachmentBudget({ entryBytes: 4000, totalBytes: 5000 });
    await bigBudget.read(memoryEntry('assets/1.bin', new Uint8Array(3000), 3000));
    await expect(bigBudget.read(memoryEntry('assets/2.bin', new Uint8Array(2500), 2500)))
      .rejects.toThrow('Archive attachments exceed total size limit');
    expect(MAX_ATTACHMENT_COMPRESSION_RATIO).toBe(200);
  });

  it('enforces TextInflationBudget per-entry and cumulative total text caps', async () => {
    const textBudget = new TextInflationBudget(100);
    const e1 = memoryEntry('a.md', new Uint8Array(60));
    const e2 = memoryEntry('b.md', new Uint8Array(60));
    expect((await textBudget.read(e1, 100, 'too large')).byteLength).toBe(60);
    await expect(textBudget.read(e2, 100, 'too large'))
      .rejects.toThrow('Archive text entries exceed total size limit');
  });
});

describe('archive/markdown-archive pure helpers', () => {
  it('parses both YAML frontmatter and legacy HTML-comment headers', () => {
    const fmNote = parseMarkdownExport([
      '---',
      'id: note_abc123',
      'title: "Linear Algebra"',
      'tags: [math, exam]',
      'favorite: true',
      'folder: STEM/Math',
      'created: 2026-01-01T00:00:00Z',
      'updated: 2026-01-02T00:00:00Z',
      'course: 18.06',
      '---',
      '',
      'Body text',
    ].join('\n'));
    expect(fmNote.explicit_id).toBe('note_abc123');
    expect(fmNote.title).toBe('Linear Algebra');
    expect(fmNote.tags).toEqual(['math', 'exam']);
    expect(fmNote.is_favorite).toBe(true);
    expect(fmNote.folder_path).toBe('STEM/Math');
    expect(fmNote.props).toEqual({ course: 18.06 });
    expect(fmNote.body).toBe('Body text');

    const legacy = parseMarkdownExport([
      '\ufeff<!-- Note ID: legacy_1 -->',
      '<!-- Favorite: true -->',
      '<!-- Tags: alpha, beta -->',
      '# Legacy Title',
      '',
      'Paragraph',
    ].join('\n'));
    expect(legacy.explicit_id).toBe('legacy_1');
    expect(legacy.title).toBe('Legacy Title');
    expect(legacy.is_favorite).toBe(true);
    expect(legacy.tags).toEqual(['alpha', 'beta']);

    const resolved = resolveImportedMarkdownTitleAndBody('dir/Legacy.md', legacy, false);
    expect(resolved.title).toBe('Legacy Title');
    expect(resolved.body).toBe('Paragraph');
  });

  it('compares RFC3339 timestamps across timezones and filters archive entries cleanly', () => {
    expect(isIncomingNotNewer('2026-01-01T08:00:00+08:00', '2026-01-01T00:00:00Z')).toBe(true);
    expect(isIncomingNotNewer('2026-01-01T08:00:01+08:00', '2026-01-01T00:00:00Z')).toBe(false);
    expect(isIncomingNotNewer('invalid-date', '2026-01-01T00:00:00Z')).toBe(true);

    expect(isSkippedArchiveSystemEntry('__MACOSX/notes/a.md')).toBe(true);
    expect(isSkippedArchiveSystemEntry('.obsidian/workspace.json')).toBe(true);
    expect(isSkippedArchiveSystemEntry('../escape.md')).toBe(true);
    expect(isImportableMarkdownEntry('README.md', true)).toBe(false);
    expect(isImportableMarkdownEntry('README.md', false)).toBe(true);
    expect(deriveArchiveEntryFolderPath('notes/Math/Calc/ch1.md', true)).toBe('Math/Calc');
    expect(deriveArchiveEntryFolderPath('notes/Math/ch1.md', false)).toBe('notes/Math');

    expect(inferWhitelistedVfsImageExt('pic.bin', 'image/png')).toBe('png');
    expect(inferWhitelistedVfsImageExt('photo.webp', null)).toBe('webp');
    expect(inferWhitelistedVfsImageExt('vector.svg', 'image/svg+xml')).toBeNull();
    expect(inferWhitelistedVfsImageExt('evil.html', 'text/html')).toBeNull();
  });
});

describe('archive/asset-rewrite pure helpers', () => {
  it('rewrites Obsidian wikilink, Markdown, and HTML image assets while preserving code spans', () => {
    const imgEntry = memoryEntry('Attachments/my chart.png', new Uint8Array([1, 2, 3]));
    const index = buildExternalAssetIndex([imgEntry]);
    const mapped = new Map<string, ArchiveEntry>();
    const destByName = new Map<string, string>();
    const body = [
      'Inline `![[my chart.png]]` stays literal.',
      '```md',
      '![[my chart.png]]',
      '![alt](../Attachments/my%20chart.png)',
      '```',
      'Real wiki: ![[my chart.png|200x100]]',
      'Real wiki alias: ![[my chart.png|Diagram]]',
      'Real md: ![plot](../Attachments/my%20chart.png "fig")',
      'Real html: <img class="x" src="../Attachments/my chart.png">',
    ].join('\n');

    const spans = computeMarkdownCodeSpans(body);
    expect(spans.length).toBe(2);

    const rewritten = rewriteExternalMarkdownAssets(
      body,
      'Sub/note.md',
      '_global/import_test',
      new Map(),
      index,
      mapped,
      destByName,
    );
    const expectedDest = 'notes_assets/_global/import_test/vault/Attachments/my_chart.png';
    expect(rewritten).toContain('Inline `![[my chart.png]]` stays literal.');
    expect(rewritten).toContain('```md\n![[my chart.png]]');
    expect(rewritten).toContain(`Real wiki: ![my chart](${expectedDest})`);
    expect(rewritten).toContain(`Real wiki alias: ![Diagram](${expectedDest})`);
    expect(rewritten).toContain(`Real md: ![plot](${expectedDest} "fig")`);
    expect(rewritten).toContain(`Real html: <img class="x" src="${expectedDest}">`);
    expect(mapped.get(expectedDest)).toBe(imgEntry);
    expect(normalizeArchiveRelativeTarget('a/b/note.md', '../../../etc/passwd')).toBeNull();
  });

  it('plans unified ZIP assets with collision disambiguation and merges folder preferences safely', () => {
    const e1 = memoryEntry('assets/sub/a b.png', new Uint8Array([1]));
    const e2 = memoryEntry('assets/sub/a:b.png', new Uint8Array([2]));
    const traversal = memoryEntry('assets/../escape.png', new Uint8Array([3]));
    const planned = planUnifiedZipAssets([e1, e2, traversal], '_global/import_1');
    expect(planned.plannedAssets.size).toBe(2);
    expect(planned.plannedAssets.get(e1)?.destination).toBe('notes_assets/_global/import_1/sub/a_b.png');
    expect(planned.plannedAssets.get(e2)?.destination).toBe('notes_assets/_global/import_1/sub/a_b_1.png');

    const prefs = new Map<string, unknown>([
      ['notes.pref.notes_folders', {
        folders: {
          f1: { title: 'Math', children: ['f2', 'n1'] },
          f2: { title: 'Algebra', children: ['n2', 'f1'] }, // cycle guarded
        },
        rootChildren: ['f1'],
      }],
    ]);
    const flat = buildFolderPathsFlat(new Set(['n1', 'n2']), prefs);
    expect(flat.notePaths.get('n1')).toBe('Math');
    expect(flat.notePaths.get('n2')).toBe('Math/Algebra');
    expect(flat.allFolderPaths).toEqual(['Math', 'Math/Algebra']);

    const hints = extractLegacyPreferenceFolderHints([...prefs.entries()]);
    expect(hints.get('n2')).toBe('Math/Algebra');

    const merged = mergeFolderPref(null, new Map([['n1', 'Math/Linear'], ['n2', null]])) as {
      folders: Record<string, { title: string; children: string[] }>;
      rootChildren: string[];
    };
    expect(merged.rootChildren).toContain('n2');
    expect(Object.values(merged.folders).some((f) => f.title === 'Linear' && f.children.includes('n1'))).toBe(true);

    expect(remapPreferenceIds({ a: 'old_1', nested: ['old_1', 'keep'] }, new Map([['old_1', 'new_1']])))
      .toEqual({ a: 'new_1', nested: ['new_1', 'keep'] });
    expect(hasNonEmptyFolderPref(null)).toBe(false);
    expect(hasNonEmptyFolderPref('')).toBe(false);
    expect(hasNonEmptyFolderPref('{invalid')).toBe(false);
    expect(hasNonEmptyFolderPref(JSON.stringify({ folders: {}, rootChildren: [] }))).toBe(false);
    expect(hasNonEmptyFolderPref(JSON.stringify({ folders: { f1: { title: 'A', children: [] } }, rootChildren: [] }))).toBe(true);
    expect(hasNonEmptyFolderPref(JSON.stringify({ folders: {}, rootChildren: ['note_1'] }))).toBe(true);
    expect(shouldReportProgress(1, 500)).toBe(true);
    expect(shouldReportProgress(500, 500)).toBe(true);
    expect(shouldReportProgress(2, 500)).toBe(false);
  });

  it('supports optional skipping of vfs:// URI scans in collectArchiveReferencedAssets', () => {
    const sampleNote: ExportNote = {
      id: 'n1',
      title: 'Note',
      content_md: '![a](notes_assets/n1/a.png) ![v](vfs://file_123)',
      tags: [],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      is_favorite: false,
      attachments: [],
      props: { cover: 'vfs://file_456', thumb: 'notes_assets/n1/b.png' },
      format: null,
      resource_id: null,
      relations: [],
    };
    const full = collectArchiveReferencedAssets([sampleNote], []);
    expect([...full.noteAssetPaths].sort()).toEqual(['notes_assets/n1/a.png', 'notes_assets/n1/b.png']);
    expect([...full.vfsImageUris].sort()).toEqual(['vfs://file_123', 'vfs://file_456']);

    const notesOnly = collectArchiveReferencedAssets([sampleNote], [], { includeVfsUris: false });
    expect([...notesOnly.noteAssetPaths].sort()).toEqual(['notes_assets/n1/a.png', 'notes_assets/n1/b.png']);
    expect(notesOnly.vfsImageUris.size).toBe(0);
  });
});

describe('archive/archive-io rollback cleanup boundary guard', () => {
  it('prunes empty directories inside namespaceRoot without pruning sibling prefix directories', () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'notes-archive-io-'));
    setNotesLocalRuntime(nodeNotesLocalRuntime);
    try {
      const targetRoot = join(tempBase, 'import_1');
      const targetNested = join(targetRoot, 'nested');
      const siblingRoot = join(tempBase, 'import_10');
      const siblingSub = join(siblingRoot, 'sub');

      mkdirSync(targetNested, { recursive: true });
      mkdirSync(siblingSub, { recursive: true });

      const targetFile = join(targetNested, 'a.png');
      const siblingFile = join(siblingRoot, 'b.png');
      const siblingNestedFile = join(siblingSub, 'c.png');
      const traversalFile = `${targetRoot}${sep}..${sep}import_10${sep}d.png`;

      writeFileSync(targetFile, 'a');
      writeFileSync(siblingFile, 'b');
      writeFileSync(siblingNestedFile, 'c');
      writeFileSync(join(siblingRoot, 'd.png'), 'd');

      cleanupRolledBackImportFiles(
        [targetFile, siblingFile, siblingNestedFile, traversalFile],
        `${targetRoot}${sep}`,
      );

      // Inside targetRoot: file unlinked and empty directories pruned cleanly.
      expect(existsSync(targetFile)).toBe(false);
      expect(existsSync(targetNested)).toBe(false);
      expect(existsSync(targetRoot)).toBe(false);

      // Outside targetRoot (sibling prefix `import_10`): directories must NEVER be pruned,
      // even when they become empty after unlink.
      expect(existsSync(siblingSub)).toBe(true);
      expect(existsSync(siblingRoot)).toBe(true);
    } finally {
      setNotesLocalRuntime(null);
      rmSync(tempBase, { recursive: true, force: true });
    }
  });
});
