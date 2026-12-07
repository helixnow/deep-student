import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';

const { list, get, create, setMetadata } = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  setMetadata: vi.fn(),
}));

vi.mock('@/dstu', () => ({
  dstu: {
    list,
    get,
    create,
    setMetadata,
  },
  updatedAtToVersionToken: (ms?: number) => (ms ? new Date(ms).toISOString() : undefined),
}));

import {
  DAILY_NOTE_DATE_PROP_KEY,
  findMatchingDailyNote,
  getInFlightDailyNoteCount,
  openOrCreateDailyNote,
  openOrCreateDailyNoteWithMeta,
  resetDailyNoteInFlightForTests,
} from '@/shared/notes/dailyNote';

function makeNode(overrides: Partial<DstuNode> & { id: string; name: string }): DstuNode {
  return {
    id: overrides.id,
    sourceId: overrides.id,
    path: overrides.path ?? `/${overrides.id}`,
    name: overrides.name,
    type: overrides.type ?? 'note',
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_005_000,
    metadata: overrides.metadata ?? {},
  };
}

describe('dailyNote service', () => {
  beforeEach(() => {
    resetDailyNoteInFlightForTests();
    list.mockReset();
    get.mockReset();
    create.mockReset();
    setMetadata.mockReset();
  });

  it('reuses an existing daily note matched by _daily_date even after title rename', async () => {
    const renamedDaily = makeNode({
      id: 'note_daily_renamed',
      name: '2026-12-07 线性代数冲刺',
      metadata: {
        props: {
          [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-07',
          study_mastery: 'learning',
        },
      },
    });
    list.mockResolvedValue({ ok: true, value: [renamedDaily] });

    const resolution = await openOrCreateDailyNoteWithMeta({
      now: new Date(2026, 11, 7, 9, 30),
    });

    expect(resolution).toEqual({
      node: renamedDaily,
      created: false,
      date: '2026-12-07',
    });
    expect(create).not.toHaveBeenCalled();
    expect(setMetadata).not.toHaveBeenCalled();
  });

  it('reuses an existing daily note matched by YYYY-MM-DD title without duplicating', async () => {
    const byTitle = makeNode({
      id: 'note_by_title',
      name: '2026-12-07',
      metadata: { props: { study_course: '高等数学' } },
    });
    list.mockResolvedValue({ ok: true, value: [byTitle] });

    const found = await openOrCreateDailyNote({
      now: new Date(2026, 11, 7, 23, 55),
    });

    expect(found.id).toBe('note_by_title');
    expect(create).not.toHaveBeenCalled();
  });

  it('atomically creates a daily study note in folderId with template and next-day review metadata', async () => {
    list.mockResolvedValue({ ok: true, value: [] });

    const createdBare = makeNode({
      id: 'note_new_daily',
      name: '2026-12-07',
      path: '/每日日志/note_new_daily',
      updatedAt: 1_765_065_600_000,
      metadata: { folderId: 'fld_journal', props: {} },
    });

    let storedProps: Record<string, unknown> = {};
    create.mockResolvedValue({ ok: true, value: createdBare });
    get
      .mockResolvedValueOnce({ ok: true, value: createdBare })
      .mockImplementationOnce(async () => ({
        ok: true,
        value: {
          ...createdBare,
          updatedAt: createdBare.updatedAt + 1000,
          metadata: { folderId: 'fld_journal', props: storedProps },
        },
      }));
    setMetadata.mockImplementation(async (_path: string, patch: { props: Record<string, unknown> }) => {
      storedProps = patch.props;
      return { ok: true, value: undefined };
    });

    const node = await openOrCreateDailyNote({
      folderId: 'fld_journal',
      course: '概率论',
      locale: 'zh-CN',
      now: new Date(2026, 11, 7, 8, 10),
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      '/',
      expect.objectContaining({
        type: 'note',
        name: '2026-12-07',
        metadata: {
          folderId: 'fld_journal',
          props: {
            [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-07',
            study_course: '概率论',
            study_mastery: 'learning',
            study_review_date: '2026-12-08',
          },
        },
      }),
    );
    const createdMarkdown = create.mock.calls[0][1].content as string;
    expect(createdMarkdown).toContain('# 2026-12-07');
    expect(createdMarkdown).toContain('## 今日重点');
    expect(createdMarkdown).toContain('- [ ] <br />');

    expect(setMetadata).toHaveBeenCalledWith(
      '/每日日志/note_new_daily',
      {
        props: {
          [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-07',
          study_course: '概率论',
          study_mastery: 'learning',
          study_review_date: '2026-12-08',
        },
      },
      new Date(1_765_065_600_000).toISOString(),
    );
    expect(node.metadata?.props).toMatchObject({
      [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-07',
      study_review_date: '2026-12-08',
      study_mastery: 'learning',
    });
  });

  it('deduplicates rapid concurrent calls via single-flight inFlightMap so only one note is created', async () => {
    let releaseCreate!: (value: { ok: true; value: DstuNode }) => void;
    const createdNode = makeNode({
      id: 'note_single_flight',
      name: '2026-12-07',
      updatedAt: 2_000_000,
    });

    list.mockResolvedValue({ ok: true, value: [] });
    create.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseCreate = resolve;
        }),
    );
    get.mockResolvedValue({
      ok: true,
      value: {
        ...createdNode,
        metadata: {
          props: {
            [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-07',
            study_mastery: 'learning',
            study_review_date: '2026-12-08',
          },
        },
      },
    });
    setMetadata.mockResolvedValue({ ok: true, value: undefined });

    const now = new Date(2026, 11, 7, 7, 0);
    const p1 = openOrCreateDailyNote({ now, folderId: 'fld_1' });
    const p2 = openOrCreateDailyNote({ now, folderId: 'fld_1' });
    const p3 = openOrCreateDailyNote({ now });

    expect(getInFlightDailyNoteCount()).toBe(1);

    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    releaseCreate({ ok: true, value: createdNode });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(r1.id).toBe('note_single_flight');
    expect(r2.id).toBe('note_single_flight');
    expect(r3.id).toBe('note_single_flight');
    expect(getInFlightDailyNoteCount()).toBe(0);
  });

  it('prefers _daily_date match over plain title match and rejects malformed explicit dates', async () => {
    const titleOnly = makeNode({ id: 'n_title', name: '2026-12-07', updatedAt: 5000 });
    const propExact = makeNode({
      id: 'n_prop',
      name: '今日复盘',
      updatedAt: 1000,
      metadata: { props: { [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-07' } },
    });
    expect(findMatchingDailyNote([titleOnly, propExact], '2026-12-07')?.id).toBe('n_prop');

    await expect(openOrCreateDailyNote({ date: '2026-02-30' })).rejects.toThrow();
  });

  it('skips extra setMetadata round-trips when dstu.create atomically persists metadata.props and backfills orphan YYYY-MM-DD notes', async () => {
    list.mockResolvedValueOnce({ ok: true, value: [] });
    const atomicCreated = makeNode({
      id: 'note_atomic_daily',
      name: '2026-12-07',
      updatedAt: 1_765_065_600_000,
      metadata: {
        folderId: 'fld_journal',
        props: {
          [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-07',
          study_mastery: 'learning',
          study_review_date: '2026-12-08',
        },
      },
    });
    create.mockResolvedValueOnce({ ok: true, value: atomicCreated });

    const createdNode = await openOrCreateDailyNote({
      folderId: 'fld_journal',
      now: new Date(2026, 11, 7, 8, 0),
    });
    expect(createdNode.id).toBe('note_atomic_daily');
    expect(setMetadata).not.toHaveBeenCalled();

    // Orphan YYYY-MM-DD note missing _daily_date gets idempotently backfilled while keeping study_course
    const orphanNode = makeNode({
      id: 'note_orphan_daily',
      name: '2026-12-09',
      path: '/note_orphan_daily',
      updatedAt: 1_765_238_400_000,
      metadata: { props: { study_course: '实变函数' } },
    });
    list.mockResolvedValueOnce({ ok: true, value: [orphanNode] });
    get
      .mockResolvedValueOnce({ ok: true, value: orphanNode })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ...orphanNode,
          updatedAt: orphanNode.updatedAt! + 1000,
          metadata: {
            props: {
              study_course: '实变函数',
              [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-09',
              study_mastery: 'learning',
              study_review_date: '2026-12-10',
            },
          },
        },
      });
    setMetadata.mockResolvedValueOnce({ ok: true, value: undefined });

    const repaired = await openOrCreateDailyNote({
      date: '2026-12-09',
      now: new Date(2026, 11, 9, 9, 0),
    });
    expect(setMetadata).toHaveBeenCalledWith(
      '/note_orphan_daily',
      {
        props: {
          study_course: '实变函数',
          [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-09',
          study_mastery: 'learning',
          study_review_date: '2026-12-10',
        },
      },
      new Date(1_765_238_400_000).toISOString(),
    );
    expect(repaired.metadata?.props).toMatchObject({
      [DAILY_NOTE_DATE_PROP_KEY]: '2026-12-09',
      study_course: '实变函数',
      study_mastery: 'learning',
      study_review_date: '2026-12-10',
    });
  });
});
