import { describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu/types';
import {
  createAppsProvider,
  formatDstuSearchSubtitle,
  stripSnippetMarkers,
  isInternalDstuPath,
  type WorkbenchSearchHost,
} from '../globalSearchProviders';
import type { AppDefinition } from '../../core/types';

function makeNode(overrides: Partial<DstuNode>): DstuNode {
  return {
    id: 'note_PHl5lOii3y',
    name: '细胞呼吸复习笔记',
    type: 'note',
    path: '/note_PHl5lOii3y',
    ...overrides,
  };
}

describe('formatDstuSearchSubtitle & isInternalDstuPath', () => {
  it('keeps the human-readable PDF source for complete links, cut-off excerpts and chat citations', () => {
    const excerpt = 'NADPH [摘自讲义第 17 页](pdfref://file_bio?page=17&quote=NADPH%20';
    expect(stripSnippetMarkers(excerpt)).toBe('NADPH 摘自讲义第 17 页');
    expect(stripSnippetMarkers(excerpt + ') ATP')).toBe('NADPH 摘自讲义第 17 页 ATP');
    expect(stripSnippetMarkers('**<mark>NADPH</mark>** [PDF@file_bio:17]')).toBe('NADPH p.17');
  });

  it('detects paths made solely of internal resource ID segments', () => {
    expect(isInternalDstuPath('/note_PHl5lOii3y')).toBe(true);
    expect(isInternalDstuPath('/fld_abc123/note_PHl5lOii3y')).toBe(true);
    expect(isInternalDstuPath('/fld_root/tb_textbook1')).toBe(true);
    expect(isInternalDstuPath('/exam_99')).toBe(true);

    expect(isInternalDstuPath('/Biology/Molecular Biology Notes.md')).toBe(false);
    expect(isInternalDstuPath('/Biology/note_PHl5lOii3y')).toBe(false);
    expect(isInternalDstuPath('')).toBe(false);
    expect(isInternalDstuPath(undefined)).toBe(false);
  });

  it('suppresses raw internal VFS ID paths when formatting subtitles', () => {
    expect(formatDstuSearchSubtitle(makeNode({ path: '/note_PHl5lOii3y' }))).toBe('');
    expect(
      formatDstuSearchSubtitle(makeNode({ path: '/fld_abc123/note_PHl5lOii3y' })),
    ).toBe('');
    expect(
      formatDstuSearchSubtitle(
        makeNode({
          path: '/note_PHl5lOii3y',
          metadata: { snippet: '…<b>有氧呼吸</b>分三个阶段…' },
        }),
      ),
    ).toBe('…有氧呼吸分三个阶段…');
  });

  it('preserves human-readable folder paths and strips only internal ID segments', () => {
    expect(
      formatDstuSearchSubtitle(
        makeNode({
          path: '/Biology/Molecular Biology Notes.md',
          metadata: { snippet: '…<b>CRISPR-Cas9</b>…' },
        }),
      ),
    ).toBe('…CRISPR-Cas9… · /Biology/Molecular Biology Notes.md');

    expect(
      formatDstuSearchSubtitle(makeNode({ path: '/Biology/note_PHl5lOii3y' })),
    ).toBe('/Biology');
  });

  it('does not leak raw app.typeId as subtitle in createAppsProvider while keeping typeId searchable', async () => {
    const flashcardsApp = {
      typeId: 'flashcards',
      nameKey: 'workbench:app.flashcards',
    } as AppDefinition;
    const host: WorkbenchSearchHost = {
      listLaunchableApps: () => [flashcardsApp],
      appName: () => '闪卡复习',
      searchCommands: () => [],
      openApp: vi.fn(),
      openCommand: vi.fn(),
      openDstu: vi.fn(),
      openChat: vi.fn(),
    };
    const provider = createAppsProvider(host);
    const items = await provider.search('flashcards', new AbortController().signal);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('闪卡复习');
    expect(items[0].subtitle).toBeUndefined();
  });
});
