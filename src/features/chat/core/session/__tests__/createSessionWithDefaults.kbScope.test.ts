import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionWithDefaults } from '../createSessionWithDefaults';
import { sessionManager } from '../sessionManager';
import { groupCache, setGroupsCache } from '../../store/groupCache';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import type { SessionGroup } from '../../../types/group';
import type { ChatSession } from '../../../types/session';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@/dstu', () => ({
  folderApi: {
    getFolder: vi.fn(async (id: string) => ({
      ok: true,
      value: { id, title: `Folder ${id}` },
    })),
  },
}));

vi.mock('../../../skills/skillDefaults', () => ({
  skillDefaults: {
    getEffective: vi.fn(() => []),
  },
}));

vi.mock('../permissionPresetDefaults', () => ({
  getDefaultPermissionPreset: vi.fn(() => 'relaxed'),
}));

function makeGroup(overrides: Partial<SessionGroup> = {}): SessionGroup {
  return {
    id: 'grp_physics',
    name: 'University Physics',
    defaultSkillIds: [],
    pinnedResourceIds: ['fld_physics_root'],
    rootFolderId: 'fld_physics_root',
    sortOrder: 0,
    persistStatus: 'active',
    createdAt: '2026-11-01T08:00:00Z',
    updatedAt: '2026-11-01T08:00:00Z',
    ...overrides,
  };
}

function makeSession(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    id: 'sess_space_new_1',
    mode: 'chat',
    title: 'New Session',
    groupId: 'grp_physics',
    persistStatus: 'active',
    createdAt: '2026-11-29T08:00:00Z',
    updatedAt: '2026-11-29T08:00:00Z',
    ...overrides,
  };
}

describe('createSessionWithDefaults study space KB scope initialization', () => {
  beforeEach(async () => {
    invokeMock.mockReset();
    groupCache.clear();
    useStudySpaceStore.getState().resetForTests();
    await sessionManager.destroyAll();
  });

  it('initializes KB scope to the space rootFolderId when creating a session with groupId', async () => {
    const group = makeGroup();
    useStudySpaceStore.getState().upsertGroupInState(group);
    const created = makeSession({ id: 'sess_kb_space_1', groupId: 'grp_physics' });

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_create_session') return created;
      if (cmd === 'chat_v2_set_rag_scope') return null;
      return null;
    });

    const result = await createSessionWithDefaults({
      mode: 'chat',
      groupId: 'grp_physics',
    });

    expect(result.id).toBe('sess_kb_space_1');
    expect(invokeMock).toHaveBeenCalledWith('chat_v2_set_rag_scope', {
      sessionId: 'sess_kb_space_1',
      folderIds: ['fld_physics_root'],
    });
  });

  it('falls back to inferLegacyRootFolderId from groupCache when studySpaceStore has not hydrated the space', async () => {
    const legacyGroup = makeGroup({
      id: 'grp_legacy',
      rootFolderId: undefined,
      pinnedResourceIds: ['file_a', 'fld_legacy_root'],
    });
    setGroupsCache([legacyGroup]);
    const created = makeSession({ id: 'sess_kb_legacy_1', groupId: 'grp_legacy' });

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_create_session') return created;
      if (cmd === 'chat_v2_set_rag_scope') return null;
      return null;
    });

    await createSessionWithDefaults({
      mode: 'chat',
      groupId: 'grp_legacy',
    });

    expect(invokeMock).toHaveBeenCalledWith('chat_v2_set_rag_scope', {
      sessionId: 'sess_kb_legacy_1',
      folderIds: ['fld_legacy_root'],
    });
  });

  it('does not restrict KB scope for inbox sessions without groupId', async () => {
    const created = makeSession({ id: 'sess_kb_inbox_1', groupId: undefined });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_create_session') return created;
      return null;
    });

    await createSessionWithDefaults({
      mode: 'chat',
      groupId: null,
    });

    expect(invokeMock).not.toHaveBeenCalledWith('chat_v2_set_rag_scope', expect.anything());
  });

  it('treats KB scope persistence failure as non-fatal and still returns the created session', async () => {
    const group = makeGroup({ id: 'grp_flaky', rootFolderId: 'fld_flaky' });
    useStudySpaceStore.getState().upsertGroupInState(group);
    const created = makeSession({ id: 'sess_kb_flaky_1', groupId: 'grp_flaky' });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_create_session') return created;
      if (cmd === 'chat_v2_set_rag_scope') throw new Error('temporary db lock');
      return null;
    });

    const result = await createSessionWithDefaults({
      mode: 'chat',
      groupId: 'grp_flaky',
    });

    expect(result.id).toBe('sess_kb_flaky_1');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
