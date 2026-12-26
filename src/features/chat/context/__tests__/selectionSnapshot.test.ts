import { beforeEach, expect, it, vi } from 'vitest';
import { prepareCliSelections } from '../messageSelections';

const { initialized, createOrReuse, get } = vi.hoisted(() => ({
  initialized: [] as string[], createOrReuse: vi.fn(), get: vi.fn(),
}));

vi.mock('@/features/chat/resources', () => ({ resourceStoreApi: { createOrReuse, get } }));
vi.mock('@/features/chat/core/session/sessionManager', () => {
  initialized.push('session');
  return { sessionManager: {} };
});
vi.mock('@/features/chat/pages/ensureActiveChatSession', () => {
  initialized.push('activation');
  return { ensureActiveChatSession: vi.fn() };
});
vi.mock('@/features/workbench/core/windowStore', () => {
  initialized.push('windows');
  return { useWindowStore: vi.fn() };
});
vi.mock('@/features/workbench/core/workbenchBus', () => {
  initialized.push('navigation');
  return { workbenchBus: {} };
});
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const pages = { sourceId: 'algebra', sourceName: '练习', pages: [2, 4], locator: 'page:2,4', text: '代数练习' };
const ref = { typeId: 'selection', resourceId: 'page-set', hash: 'revision' };

beforeEach(() => {
  createOrReuse.mockReset().mockResolvedValue({ ...ref, isNew: false });
  get.mockReset().mockImplementation(async () => ({
    ...createOrReuse.mock.calls[0][0], id: ref.resourceId, hash: ref.hash,
  }));
});

it('prepares and verifies an immutable PDF selection without initializing chat or window routing', async () => {
  const result = await prepareCliSelections([], pages);
  expect(result.refs).toMatchObject([ref]);
  expect(result.text).toContain('代数练习');
  expect(result.text).toContain('page:2,4');
  expect(createOrReuse).toHaveBeenCalledWith(expect.objectContaining({
    type: 'retrieval', sourceId: pages.sourceId, metadata: { title: result.refs[0].displayName },
  }));
  expect(JSON.parse(createOrReuse.mock.calls[0][0].data)).toEqual({
    text: pages.text,
    source: { kind: 'pdf', pagesContext: true, pages: pages.pages, locator: pages.locator,
      sourceId: pages.sourceId, title: pages.sourceName },
  });
  expect(get).toHaveBeenCalledWith(ref.resourceId);
  expect(initialized).toEqual([]);
});

it('deduplicates a reused snapshot against pending selections and reads it once', async () => {
  const result = await prepareCliSelections([ref], pages);
  expect(result.refs).toHaveLength(1);
  expect(get).toHaveBeenCalledTimes(1);
  expect(result.text.match(/代数练习/g)).toHaveLength(1);
});

it('refuses a snapshot whose stored revision changed before readback', async () => {
  get.mockResolvedValueOnce({ id: ref.resourceId, hash: 'newer', type: 'retrieval',
    data: JSON.stringify({ text: '新版内容', source: { kind: 'pdf' } }) });
  await expect(prepareCliSelections([], pages)).rejects.toThrow('Selection is no longer available');
});
