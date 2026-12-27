import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';

const { data } = vi.hoisted(() => ({ data: {
  nodes: [] as DstuNode[],
  watchers: new Set<(event: { type: string; node: DstuNode; path: string }) => void>(),
  createdContent: '',
} }));
vi.mock('@/dstu', () => ({
  dstu: {
    list: async (_path: string, options: { typeFilter?: string; isFavorite?: boolean }) => ({
      ok: true, value: options?.isFavorite ? [] : data.nodes.filter((node) => !options?.typeFilter || node.type === options.typeFilter),
    }),
    watch: (_path: string, callback: (event: { type: string; node: DstuNode; path: string }) => void) => {
      data.watchers.add(callback); return () => data.watchers.delete(callback);
    },
    getContent: async () => ({ ok: true, value: '' }),
    search: async () => ({ ok: true, value: [] }),
    create: async (_path: string, options: { name: string; content: string }) => {
      data.createdContent = options.content;
      const node = { id: 'note_created', sourceId: 'note_created', path: '/note_created', name: options.name, type: 'note', createdAt: 1000, updatedAt: 1000, metadata: {} } as DstuNode;
      data.nodes.push(node); return { ok: true, value: node };
    },
    get: async (path: string) => ({ ok: true, value: data.nodes.find((node) => node.path === path) }),
    setMetadata: async (path: string, metadata: Record<string, unknown>) => {
      const node = data.nodes.find((node) => node.path === path)!;
      node.metadata = metadata; node.updatedAt += 1000;
      return { ok: true, value: undefined };
    },
  },
  folderApi: {
    listFolders: async () => ({ ok: true, value: [] }),
    getFolderTree: async () => ({ ok: true, value: [] }),
  },
  trashApi: { listTrash: async () => ({ ok: true, value: [] }) },
  createEmpty: vi.fn(),
  updatedAtToVersionToken: (ms: number) => new Date(ms).toISOString(),
}));
vi.mock('@/utils/notesApi', () => ({ NotesAPI: { listTags: async () => [] } }));
vi.mock('@/features/learning-hub/apps/UnifiedAppPanel', () => ({
  default: ({ resourceId }: { resourceId: string }) => <div data-testid={`opened-${resourceId}`} />,
}));
vi.mock('../NotesBacklinksPanel', () => ({ NotesBacklinksPanel: () => null }));
vi.mock('../wikilinkRenameSync', () => ({ syncWikiLinksAfterNoteRename: vi.fn() }));
import { NotesWorkspaceApp } from '../NotesWorkspaceApp';
import { resetWorkspaceRegistryForTests } from '../workspaceRegistry';

async function openWorkspace(windowId: string) {
  render(<NotesWorkspaceApp windowId={windowId} instanceKey={null} launchPayload={null} isActive isVisible
    onTitleChange={vi.fn()} requestClose={vi.fn()} />);
  await screen.findByText('微积分');
}

describe('NotesWorkspaceApp learning views', () => {
  beforeEach(() => {
    localStorage.clear(); resetWorkspaceRegistryForTests(); data.watchers.clear();
    data.nodes = [
      { id: 'n1', sourceId: 'n1', path: '/n1', name: '微积分', type: 'note', createdAt: 1, updatedAt: 1,
        metadata: { props: { study_mastery: 'learning', study_review_date: '2020-01-01' } } },
      { id: 'n2', sourceId: 'n2', path: '/n2', name: '英语', type: 'note', createdAt: 1, updatedAt: 1,
        metadata: { props: { study_mastery: 'mastered' } } },
    ];
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('keeps the notes explorer focused on the file tree without a multi-view switcher', async () => {
    await openWorkspace('study-test');

    expect(screen.queryByRole('radiogroup', { name: '笔记学习视图' })).toBeNull();
    expect(screen.getByRole('tree')).toBeInTheDocument();

    fireEvent.click(screen.getByText('微积分'));
    await screen.findByTestId('opened-n1');

    const changed: DstuNode = {
      ...data.nodes[0],
      name: '微积分（修订）',
      updatedAt: 2,
      metadata: { props: { study_mastery: 'mastered', study_review_date: '2099-01-01' } },
    };
    act(() => data.watchers.forEach((callback) => callback({ type: 'updated', node: changed, path: changed.path })));
    expect(await screen.findByText('微积分（修订）')).toBeInTheDocument();
  });

  it('applies the same code-point limit when creating a folder as when renaming a tree item', async () => {
    await openWorkspace('new-folder');
    fireEvent.click(screen.getByRole('button', { name: '新建' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /新建文件夹|New folder/ }));
    const input = screen.getByRole('textbox', { name: /新建文件夹|New folder/ });
    const limit = '📚'.repeat(500);
    fireEvent.change(input, { target: { value: '\u0001' + limit + '末尾' } });
    expect(input).toHaveValue(limit);
    expect(screen.getByText(/500 *\/ *500/)).toHaveAttribute('data-at-limit', 'true');
    fireEvent.change(input, { target: { value: '📚'.repeat(450) } });
    expect(document.querySelector('.notes-inline-counter')).toBeNull();
  });

  it('creates a course note through the visible workspace entry and opens the initialized note', async () => {
    await openWorkspace('study-create');
    fireEvent.click(screen.getByRole('button', { name: '新建' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '新建学习笔记' }));
    fireEvent.change(screen.getByLabelText('笔记标题'), { target: { value: '积分练习' } });
    fireEvent.change(screen.getByLabelText('所属课程'), { target: { value: '高数' } });
    fireEvent.change(screen.getByLabelText('新建模板'), { target: { value: 'lecture' } });
    fireEvent.click(screen.getByRole('button', { name: '创建笔记' }));
    await screen.findByTestId('opened-note_created');
    expect(data.createdContent).toContain('本节目标');
    expect(data.nodes.find((node) => node.id === 'note_created')?.metadata?.props).toEqual({ study_course: '高数' });
  });
});
