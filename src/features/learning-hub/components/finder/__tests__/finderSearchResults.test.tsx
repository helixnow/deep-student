import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu/types';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import en from '@/locales/en-US/learningHub.json';
import zh from '@/locales/zh-CN/learningHub.json';
import { SortableFinderFileItem } from '../FinderFileItem';
import { FinderFileList } from '../FinderFileList';

const i18n = createInstance();
const readiness = vi.hoisted(() => ({ ready: false, vectorIndexAvailable: true }));
vi.mock('@/hooks/useEmbeddingReadiness', () => ({
  useEmbeddingReadiness: () => readiness,
  isVectorIndexUnavailable: () => !readiness.vectorIndexAvailable,
}));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }),
}));

beforeAll(async () => {
  await i18n.init({ lng: 'zh', defaultNS: 'learningHub', resources: {
    en: { learningHub: en }, zh: { learningHub: zh },
  } });
});
afterEach(cleanup);

const note: DstuNode = {
  id: 'note_1', sourceId: 'note_1', name: '课堂笔记', type: 'note', path: '/note_1', createdAt: 1, updatedAt: 1,
};

it.each(['zh', 'en'])('shows a confirmed %s source for untagged facts and never infers it from user tags', async lang => {
  await i18n.changeLanguage(lang);
  const strings = (lang === 'zh' ? zh : en).finder.memoryMeta;
  const row = (metadata: DstuNode['metadata'], viewMode: 'grid' | 'list' = 'list') => (
    <ContainerSizeProvider width={360}>
      <SortableFinderFileItem item={{ ...note, metadata }} id={note.id} viewMode={viewMode}
        onSelect={vi.fn()} onOpen={vi.fn()} isSelected={false} />
    </ContainerSizeProvider>
  );
  const { rerender, container } = render(row({ isMemory: true, tags: [] }));
  expect(screen.getByRole('option')).toHaveAccessibleName(`${note.name} · ${strings.source}`);
  expect(screen.getByRole('option')).toHaveTextContent(strings.type.fact);
  rerender(row({ isMemory: true, tags: ['_purpose:supplementary'] }));
  expect(screen.getByRole('option')).toHaveTextContent(strings.type.fact);
  rerender(row({ isMemory: true, tags: ['_type:study'], snippet: '光反应产生 ATP', snippetQuery: 'ATP' }));
  expect(screen.getByRole('option')).toHaveTextContent(strings.type.study);
  expect(container.querySelector('mark')).toHaveTextContent('ATP');
  rerender(row({ isMemory: true, tags: [] }, 'grid'));
  expect(screen.getByText(strings.source)).toBeVisible();
  rerender(row({ isMemory: true, tags: ['_type:' + 'legacy'.repeat(80)] }));
  expect(screen.getByRole('option')).toHaveTextContent(strings.source);
  expect(screen.getByRole('option')).not.toHaveTextContent('legacy');
  rerender(row({ isMemory: false, tags: ['_type:study', '_important'] }));
  expect(screen.getByRole('option')).toHaveAccessibleName(note.name);
  expect(screen.getByRole('option')).not.toHaveTextContent(strings.type.study);
  rerender(row({ isMemory: false, matchSource: 'index', snippet: '旧版 ATP' }));
  expect(screen.getByRole('option')).toHaveTextContent(lang === 'zh' ? '[索引] 旧版 ATP' : '[Index] 旧版 ATP');
  expect(container.querySelector('mark')).toBeNull();
});

it('explains PDF coverage on partial and empty results only when supported by readiness', async () => {
  await i18n.changeLanguage('en');
  const props = {
    items: [note], viewMode: 'list' as const, selectedIds: new Set<string>(), onOpen: vi.fn(),
    onSelect: vi.fn(), onContextMenu: vi.fn(), isLoading: false, error: null, searchQuery: 'ATP',
  };
  const { rerender } = render(<FinderFileList {...props} />);
  expect(screen.getByText(en.finder.searchCoverageMissing)).toBeVisible();
  rerender(<FinderFileList {...props} items={[]} />);
  expect(screen.getByText(en.finder.searchCoverageMissing)).toBeVisible();
  rerender(<FinderFileList {...props} isTrashView />);
  expect(screen.queryByText(en.finder.searchCoverageMissing)).toBeNull();
  readiness.ready = true;
  rerender(<FinderFileList {...props} />);
  expect(screen.queryByText(en.finder.searchCoverageMissing)).toBeNull();
  rerender(<FinderFileList {...props} items={[]} />);
  expect(screen.getByText(en.finder.searchCoverage)).toBeVisible();
  readiness.ready = false;
});

it('distinguishes waiting, retry and no matches without replacing the search term', async () => {
  await i18n.changeLanguage('en');
  const onRetry = vi.fn();
  const onClearSearch = vi.fn();
  const props = {
    items: [], viewMode: 'list' as const, selectedIds: new Set<string>(), onOpen: vi.fn(),
    onSelect: vi.fn(), onContextMenu: vi.fn(), onRetry, onClearSearch, searchQuery: 'ATP',
  };
  const { rerender } = render(<FinderFileList {...props} isLoading error={null} />);
  expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
  expect(screen.getByRole('status')).toHaveTextContent(en.finder.loading.search);
  rerender(<FinderFileList {...props} isLoading={false} error="Offline" />);
  expect(screen.getByRole('alert')).toHaveTextContent(en.finder.error.search);
  fireEvent.click(screen.getByRole('button', { name: en.finder.error.retry }));
  expect(onRetry).toHaveBeenCalledOnce();
  expect(onClearSearch).not.toHaveBeenCalled();
  rerender(<FinderFileList {...props} isLoading={false} error={null} />);
  expect(screen.getByRole('status')).toHaveTextContent('ATP');
  fireEvent.click(screen.getByRole('button', { name: en.finder.empty.clearSearch }));
  expect(onClearSearch).toHaveBeenCalledOnce();
});
