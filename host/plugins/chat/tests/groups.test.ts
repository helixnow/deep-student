import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import plugin from '../index.ts';
import vfsRepositories from '../../vfs-repos/index.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { databaseFixture } from './database-fixture.ts';
import { createGroup, getGroup, listGroups } from '../repository/groups.ts';
import { createSession, getSession } from '../repository/sessions.ts';
import { createMessage } from '../repository/messages.ts';
import { createBlock } from '../repository/blocks.ts';
import { createVfsFolder, getVfsFolder, newVfsFolder } from '../repository/vfs-folders.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { newSession } from '../src/types.ts';
import { ChatV2Error, ChatV2State } from '../api.ts';
import { StudySpaceRepo } from '../../vfs-repos/api.ts';
import type { SessionGroup } from '../api.ts';
import { ensureGroupFolder, topicFolderTitle, type VfsFolderServiceLike } from '../src/group-actions.ts';

function group(id: string, name: string, extra: Partial<SessionGroup> = {}): SessionGroup {
  return {
    id, name, defaultSkillIds: [], pinnedResourceIds: [], sortOrder: 1, persistStatus: 'active',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra,
  };
}

describe('chat_v2 topic (group) commands', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  let vfsDb: DatabaseHandle;
  beforeEach(async () => {
    f = databaseFixture();
    const report = f.coordinator.migrateSingle('vfs');
    if (!report.success) throw new Error(JSON.stringify(report));
    vfsDb = f.storage.database('vfs');
    const vfs: VfsFolderServiceLike = { version: 1, database: { getConnSafe: () => vfsDb } };
    const platform = process.platform;
    if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
      throw new Error(`Unsupported desktop test platform: ${platform}`);
    }
    host = await createTestHost({
      plugins: [vfsRepositories, plugin],
      provide: {
        storage: f.storage, vfs, paths: createPaths({ dataDir: f.root, platform }),
        runtimeRoots: { rootById: (id: string, context: unknown) => {
          expect(context).toEqual({ session_id: 'session-preview' });
          if (id === 'root_valid') return { path: '/Users/test/root' };
          throw new Error('runtime root not found');
        } },
      },
    });
  }, 60_000);
  afterEach(async () => { await host.dispose(); f.dispose(); });

  it('publishes group changes after the AI-facing Study Space service writes them', () => {
    const group = host.ctx.chatSession.createStudySpaceGroup!({ name: 'Physics' });
    expect(host.eventsNamed('chat-v2:groups-updated')).toEqual([group.id]);
    const update = { groupId: group.id, name: 'Physics and optics' };
    host.ctx.chatSession.updateStudySpaceGroup!(update);
    expect(host.eventsNamed('chat-v2:groups-updated')).toEqual([group.id, group.id]);
    expect(getGroup(f.db, group.id)?.name).toBe('Physics and optics');
  });

  it('topic_folder_title sanitises control characters, separators and blank names', () => {
    expect(topicFolderTitle('  Maths / Algebra  ')).toBe('Maths _ Algebra');
    expect(topicFolderTitle('__topic__')).toBe('topic');
    expect(topicFolderTitle('\\bad\0name')).toBe('bad_name');
    expect(topicFolderTitle('   ')).toBe('未命名课题');
    expect(topicFolderTitle('_ _')).toBe('未命名课题');
    expect(topicFolderTitle('x'.repeat(150))).toHaveLength(100);
    expect(topicFolderTitle(`a${String.fromCharCode(0x85)}b`)).toBe('a_b');
  });

  it('get_group creates a root topic folder for active groups and persists it', async () => {
    createGroup(f.db, group('group_alpha', 'Alpha'));
    const returned = await host.invoke<SessionGroup>('chat_v2_get_group', { groupId: 'group_alpha' });
    expect(returned.pinnedResourceIds).toHaveLength(1);
    const folderId = returned.pinnedResourceIds[0]!;
    expect(folderId.startsWith('fld_')).toBe(true);
    const folder = getVfsFolder(vfsDb, folderId, host.ctx.vfsRepo.folders)!;
    expect(folder.title).toBe('Alpha');
    expect(folder.parentId).toBeNull();
    expect(folder.icon).toBe('folder');
    expect(getGroup(f.db, 'group_alpha')!.pinnedResourceIds).toEqual([folderId]);

    // Idempotent: the pinned root folder is reused, not duplicated.
    const again = await host.invoke<SessionGroup>('chat_v2_get_group', { groupId: 'group_alpha' });
    expect(again.pinnedResourceIds).toEqual([folderId]);
  });

  it('get_group reuses a pinned root folder and renames it to the group title', async () => {
    const existing = newVfsFolder('Old name', null, null);
    createVfsFolder(vfsDb, existing, host.ctx.vfsRepo.folders);
    createGroup(f.db, group('group_rename', 'New name', {
      pinnedResourceIds: [existing.id, ' fld_unrelated'],
    }));
    const returned = await host.invoke<SessionGroup>('chat_v2_get_group', { groupId: 'group_rename' });
    expect(returned.pinnedResourceIds).toEqual([existing.id, ' fld_unrelated']);
    expect(getVfsFolder(vfsDb, existing.id, host.ctx.vfsRepo.folders)!.title).toBe('New name');
  });

  it('keeps pinned folders as references when creating a group, including same-name folders and other roots', async () => {
    const folders = host.ctx.vfsRepo.folders;
    const existing = newVfsFolder('资料', null, 'book');
    createVfsFolder(vfsDb, existing, folders);
    const chemistry = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: 'Chemistry' } });
    const pins = [existing.id, 'note_user', chemistry.rootFolderId!];
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', {
      request: { name: '资料', pinnedResourceIds: pins },
    });
    expect(created.pinnedResourceIds).toEqual([created.rootFolderId, ...pins]);
    expect(getVfsFolder(vfsDb, created.rootFolderId!, folders)?.title).toBe('资料 (1)');
    const computing = await host.invoke<SessionGroup>('chat_v2_create_group', {
      request: { name: 'Computing', pinnedResourceIds: [chemistry.rootFolderId] },
    });
    expect(computing.rootFolderId).not.toBe(chemistry.rootFolderId);
    expect(computing.pinnedResourceIds).toEqual([computing.rootFolderId, chemistry.rootFolderId]);
    const renamed = await host.invoke<SessionGroup>('chat_v2_update_group', {
      groupId: created.id, request: { name: '资料 / 冲刺', pinnedResourceIds: pins },
    });
    expect(renamed.rootFolderId).toBe(created.rootFolderId);
    await host.invoke('chat_v2_list_groups', {});
    expect(getVfsFolder(vfsDb, created.rootFolderId!, folders)?.title).toBe('资料 _ 冲刺');
    expect(getVfsFolder(vfsDb, existing.id, folders)).toMatchObject({ title: '资料', icon: 'book' });
    expect(getVfsFolder(vfsDb, chemistry.rootFolderId!, folders)?.title).toBe('Chemistry');
  });

  it('keeps explicit directory names and independent folder edits on reads, unrelated updates and restore', async () => {
    const folders = host.ctx.vfsRepo.folders;
    const root = newVfsFolder('My library', null, 'book');
    createVfsFolder(vfsDb, root, folders);
    const group = await host.invoke<SessionGroup>('chat_v2_create_group', {
      request: { name: 'Exam', rootFolderId: root.id, pinnedResourceIds: ['note_extra'] },
    });
    expect(group.rootFolderId).toBe(root.id);
    expect(getVfsFolder(vfsDb, root.id, folders)?.title).toBe('My library');
    folders.updateFolder(vfsDb, { ...folders.getFolder(vfsDb, root.id)!, title: 'My syllabus' });
    await host.invoke('chat_v2_get_group', { groupId: group.id });
    await host.invoke('chat_v2_update_group', { groupId: group.id, request: { color: '#abc' } });
    await host.invoke('chat_v2_archive_group', { groupId: group.id });
    await host.invoke('chat_v2_restore_group', { groupId: group.id });
    await host.invoke('chat_v2_list_groups', {});
    expect(getVfsFolder(vfsDb, root.id, folders)?.title).toBe('My syllabus');
    expect(getGroup(f.db, group.id)?.pinnedResourceIds).toEqual([root.id, 'note_extra']);
  });

  it('rolls back a provisioned folder and group when profile creation fails, then creates exactly one on retry', async () => {
    const request = { name: 'Retry' };
    const count = () => vfsDb.pluck("SELECT COUNT(*) FROM folders WHERE title LIKE 'Retry%'");
    vfsDb.exec(`CREATE TEMP TRIGGER fail_profile BEFORE INSERT ON vfs_study_space_profiles
      BEGIN SELECT RAISE(ABORT, 'profile unavailable'); END`);
    await expect(host.invoke('chat_v2_create_group', { request })).rejects.toBeDefined();
    expect(listGroups(f.db, 'active', null)).toEqual([]);
    expect(count()).toBe(0);
    vfsDb.exec('DROP TRIGGER fail_profile');
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', { request });
    expect(listGroups(f.db, 'active', null)).toHaveLength(1);
    expect(count()).toBe(1);
    expect(new StudySpaceRepo().getProfile(vfsDb, created.id)?.rootFolderId).toBe(created.rootFolderId);
  });

  it('exposes the committed chat ID on a late VFS commit failure and repairs that same group in place', () => {
    // A deferred constraint fails at COMMIT, after both INSERT statements ran.
    vfsDb.exec(`PRAGMA foreign_keys = ON;
      CREATE TEMP TABLE parent_probe (id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE child_probe (id INTEGER REFERENCES parent_probe(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER delay_failure AFTER INSERT ON vfs_study_space_profiles
        BEGIN INSERT INTO child_probe VALUES (1); END`);
    let partial: SessionGroup | undefined;
    try {
      host.ctx.chatSession.createStudySpaceGroup!({ name: 'Late commit', pinnedResourceIds: ['note_keep'] });
    } catch (error) {
      partial = (error as Error & { partialGroup?: SessionGroup }).partialGroup;
    }
    const repo = new StudySpaceRepo();
    expect(partial?.id).toBeTruthy();
    const groupId = partial!.id;
    expect(getGroup(f.db, groupId)?.name).toBe('Late commit');
    expect(repo.getProfile(vfsDb, groupId)).toBeNull();
    expect(host.ctx.vfsRepo.folders.folderExists(vfsDb, partial!.rootFolderId!)).toBe(false);
    vfsDb.exec('DROP TRIGGER delay_failure');
    const retry = { groupId, name: 'Late commit' };
    const repaired = host.ctx.chatSession.updateStudySpaceGroup!(retry);
    expect(listGroups(f.db, 'active', null)).toHaveLength(1);
    expect(repaired.id).toBe(groupId);
    expect(repaired.pinnedResourceIds).toEqual([repaired.rootFolderId, 'note_keep']);
    expect(repo.getProfile(vfsDb, groupId)?.rootFolderId).toBe(repaired.rootFolderId);
  });

  it('propagates a profile read failure and retries legacy root repair without leaving a second folder', async () => {
    const old = newVfsFolder('Old name', null, null);
    createVfsFolder(vfsDb, old, host.ctx.vfsRepo.folders);
    createGroup(f.db, group('group_legacy', 'Old group', {
      rootFolderId: null, pinnedResourceIds: ['note_old', old.id],
    }));
    createGroup(f.db, group('group_empty', 'Fresh'));
    const count = () => vfsDb.pluck('SELECT COUNT(*) FROM folders');
    const before = count();
    vfsDb.exec('CREATE TEMP VIEW vfs_study_space_profiles AS SELECT * FROM missing_profile_table');
    await expect(host.invoke('chat_v2_get_group', { groupId: 'group_empty' })).rejects.toBeDefined();
    expect(count()).toBe(before);
    expect(getGroup(f.db, 'group_empty')?.pinnedResourceIds).toEqual([]);
    vfsDb.exec('DROP VIEW temp.vfs_study_space_profiles');
    const list = () => host.invoke<SessionGroup[]>('chat_v2_list_groups', { status: 'active' });
    const groups = await list();
    expect(groups.find(item => item.id === 'group_legacy')).toMatchObject({
      rootFolderId: old.id, pinnedResourceIds: [old.id, 'note_old'],
    });
    expect(getVfsFolder(vfsDb, old.id, host.ctx.vfsRepo.folders)?.title).toBe('Old group');
    expect(await list()).toHaveLength(2);
    expect(count()).toBe(Number(before) + 1);
  });

  it('does not retitle a shared folder when one of its groups is renamed', async () => {
    const first = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: 'Shared' } });
    const second = await host.invoke<SessionGroup>('chat_v2_create_group', {
      request: { name: 'Reading', rootFolderId: first.rootFolderId },
    });
    await host.invoke('chat_v2_update_group', { groupId: first.id, request: { name: 'New name' } });
    await host.invoke('chat_v2_list_groups', {});
    expect(getGroup(f.db, second.id)?.rootFolderId).toBe(first.rootFolderId);
    expect(getVfsFolder(vfsDb, first.rootFolderId!, host.ctx.vfsRepo.folders)?.title).toBe('Shared');
  });

  it('keeps the chat root and both mounts intact on a conflicting rebind and supports retry', async () => {
    const repo = new StudySpaceRepo();
    const a = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: 'A' } });
    const b = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: 'B' } });
    const [first, second] = [a, b].map(g => repo.addMount(vfsDb, {
      spaceId: g.id, targetFolderId: g.rootFolderId!, itemType: 'note', itemId: 'note_joint',
    }));
    const rebind = () => host.invoke('chat_v2_update_group', {
      groupId: a.id, request: { rootFolderId: b.rootFolderId },
    });
    await expect(rebind()).rejects.toBeDefined();
    expect(getGroup(f.db, a.id)?.rootFolderId).toBe(a.rootFolderId);
    expect(repo.getProfile(vfsDb, a.id)?.rootFolderId).toBe(a.rootFolderId);
    expect(repo.listMounts(vfsDb, { spaceId: a.id })).toEqual([first]);
    expect(repo.listMounts(vfsDb, { spaceId: b.id })).toEqual([second]);
    expect(getVfsFolder(vfsDb, b.rootFolderId!, host.ctx.vfsRepo.folders)?.title).toBe('B');
    await expect(host.invoke('chat_v2_list_groups', {})).resolves.toHaveLength(2);
    repo.removeMount(vfsDb, { mountId: second!.id });
    await rebind();
    expect(repo.listMounts(vfsDb, { spaceId: a.id })).toEqual([{ ...first, targetFolderId: b.rootFolderId }]);
    expect(getGroup(f.db, a.id)?.rootFolderId).toBe(b.rootFolderId);
  });

  it('get_group returns null for missing groups and leaves archived groups untouched', async () => {
    await expect(host.invoke('chat_v2_get_group', { groupId: 'group_missing' })).resolves.toBeNull();
    createGroup(f.db, group('group_archived', 'Archived', { persistStatus: 'archived' }));
    const returned = await host.invoke<SessionGroup>('chat_v2_get_group', { groupId: 'group_archived' });
    expect(returned!.pinnedResourceIds).toEqual([]);
    expect(getVfsFolder(vfsDb, 'fld_none', host.ctx.vfsRepo.folders)).toBeNull();
  });

  it('list_groups filters by status and workspace and only provisions active groups', async () => {
    createGroup(f.db, group('group_one', 'One', { workspaceId: 'ws_a' }));
    createGroup(f.db, group('group_two', 'Two', { workspaceId: 'ws_b', sortOrder: 2 }));
    createGroup(f.db, group('group_old', 'Old', { persistStatus: 'archived', sortOrder: 3 }));

    const all = await host.invoke<SessionGroup[]>('chat_v2_list_groups', {});
    expect(all.map(item => item.id)).toEqual(['group_one', 'group_two', 'group_old']);
    expect(all[0]!.pinnedResourceIds).toHaveLength(1);
    expect(all[1]!.pinnedResourceIds).toHaveLength(1);
    expect(all[2]!.pinnedResourceIds).toEqual([]);

    const scoped = await host.invoke<SessionGroup[]>('chat_v2_list_groups', {
      status: 'active', workspaceId: 'ws_b',
    });
    expect(scoped.map(item => item.id)).toEqual(['group_two']);
    expect(getGroup(f.db, 'group_two')!.pinnedResourceIds).toEqual(scoped[0]!.pinnedResourceIds);
  });

  it('archive_group marks the group and its active sessions, then delete_group purges them', async () => {
    createGroup(f.db, group('group_work', 'Work'));
    const session = newSession('sess_group_work', 'chat');
    session.groupId = 'group_work';
    createSession(f.db, session);
    createMessage(f.db, {
      id: 'msg_group_work', sessionId: 'sess_group_work', role: 'user', timestamp: 1, blockIds: [],
    });

    await expect(host.invoke('chat_v2_delete_group', { groupId: 'group_work' }))
      .rejects.toBe(new ChatV2Error('Validation', '请先归档课题，再从归档页永久删除。').toCommandError());

    await expect(host.invoke('chat_v2_archive_group', { groupId: 'group_work' })).resolves.toBeNull();
    const archivedGroup = getGroup(f.db, 'group_work')!;
    expect(archivedGroup.persistStatus).toBe('archived');
    const archivedSession = getSession(f.db, 'sess_group_work')!;
    expect(archivedSession.persistStatus).toBe('archived');
    expect((archivedSession.metadata as Record<string, unknown>).groupArchivedBy).toMatchObject({
      groupId: 'group_work',
    });

    await expect(host.invoke('chat_v2_delete_group', { groupId: 'group_work' })).resolves.toBeNull();
    expect(getGroup(f.db, 'group_work')).toBeNull();
    expect(getSession(f.db, 'sess_group_work')).toBeNull();
    await expect(host.invoke('chat_v2_delete_group', { groupId: 'group_work' }))
      .rejects.toBe(new ChatV2Error('GroupNotFound', 'group_work').toCommandError());
  });

  it('restore_group restores the group and its sessions and provisions the topic folder', async () => {
    createGroup(f.db, group('group_restore', 'Restore'));
    const autoArchived = newSession('sess_auto_archived', 'chat');
    autoArchived.groupId = 'group_restore';
    createSession(f.db, autoArchived);
    const manual = newSession('sess_manual_archived', 'chat');
    manual.groupId = 'group_restore';
    manual.metadata = { manuallyArchivedBy: { archivedAt: '2026-01-01T00:00:00Z' } };
    createSession(f.db, manual);

    await host.invoke('chat_v2_archive_group', { groupId: 'group_restore' });
    // Simulate a manual archive that happened before the group archive.
    f.db.run(`UPDATE chat_v2_sessions SET metadata_json = ?2 WHERE id = ?1`, [
      'sess_manual_archived', JSON.stringify({ manuallyArchivedBy: { archivedAt: '2026-01-01T00:00:00Z' } }),
    ]);

    const restored = await host.invoke<SessionGroup>('chat_v2_restore_group', { groupId: 'group_restore' });
    expect(restored.persistStatus).toBe('active');
    expect(restored.pinnedResourceIds).toHaveLength(1);
    expect(getSession(f.db, 'sess_auto_archived')!.persistStatus).toBe('active');
    expect((getSession(f.db, 'sess_auto_archived')!.metadata as Record<string, unknown>).groupArchivedBy)
      .toBeUndefined();
    // Manually archived sessions keep their archived state and marker.
    const stillArchived = getSession(f.db, 'sess_manual_archived')!;
    expect(stillArchived.persistStatus).toBe('archived');
    expect((stillArchived.metadata as Record<string, unknown>).manuallyArchivedBy).toBeDefined();
  });

  it('delete_group refuses streaming sessions and running anki generation', async () => {
    createGroup(f.db, group('group_guard', 'Guard', { persistStatus: 'archived' }));
    const session = newSession('sess_group_guard', 'chat');
    session.groupId = 'group_guard';
    createSession(f.db, session);

    const state = host.ctx.get('chatState') as ChatV2State;
    const token = state.registerStream('sess_group_guard');
    await expect(host.invoke('chat_v2_delete_group', { groupId: 'group_guard' }))
      .rejects.toBe(new ChatV2Error('Other',
        'Cannot delete topic while a session is streaming. Please wait for completion or cancel first.')
        .toCommandError());
    state.removeStream('sess_group_guard');
    token.abort();

    createMessage(f.db, {
      id: 'msg_group_anki', sessionId: 'sess_group_guard', role: 'assistant', timestamp: 1,
      blockIds: ['blk_group_anki'],
    });
    createBlock(f.db, {
      id: 'blk_group_anki', messageId: 'msg_group_anki', type: 'anki_cards', status: 'running',
      blockIndex: 0,
    });
    await expect(host.invoke('chat_v2_delete_group', { groupId: 'group_guard' }))
      .rejects.toBe(new ChatV2Error('Other',
        'Cannot delete topic while ChatAnki generation is still running. Please wait for completion or cancel first.')
        .toCommandError());
    expect(getGroup(f.db, 'group_guard')).not.toBeNull();
  });

  it('list_groups keeps inactive groups untouched and updates only changed pins', async () => {
    createGroup(f.db, group('group_stable', 'Stable'));
    const first = await host.invoke<SessionGroup[]>('chat_v2_list_groups', {});
    const pinned = first[0]!.pinnedResourceIds;
    const before = getGroup(f.db, 'group_stable')!.updatedAt;
    const second = await host.invoke<SessionGroup[]>('chat_v2_list_groups', {});
    expect(second[0]!.pinnedResourceIds).toEqual(pinned);
    expect(getGroup(f.db, 'group_stable')!.updatedAt).toBe(before);

    // A group whose pinned folder was deleted gets a fresh root folder.
    vfsDb.run('UPDATE folders SET deleted_at = ?2 WHERE id = ?1', [pinned[0]!, Date.now()]);
    const third = await host.invoke<SessionGroup[]>('chat_v2_list_groups', {});
    // A dead topic root is replaced, not kept as a pinned retrieval target.
    expect(third[0]!.pinnedResourceIds).toHaveLength(1);
    expect(third[0]!.pinnedResourceIds[0]).not.toBe(pinned[0]);
    expect(listGroups(f.db, 'active', null)).toHaveLength(1);
  });
  it('create_group appends sort order, provisions the topic folder and resolves runtime roots', async () => {
    createGroup(f.db, group('group_existing', 'Existing', { sortOrder: 4, workspaceId: 'ws_1' }));
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', {
      request: {
        name: 'Physics', description: 'd', icon: 'atom', color: '#fff', systemPrompt: 'sp',
        defaultSkillIds: ['skill_a'], pinnedResourceIds: [], workspaceId: 'ws_1',
        defaultRuntimeRootId: 'root_valid', preferredProjectRootPath: '/client/path',
      },
    });
    expect(created.id.startsWith('group_')).toBe(true);
    expect(created.sortOrder).toBe(5);
    expect(created.persistStatus).toBe('active');
    expect(created.defaultSkillIds).toEqual(['skill_a']);
    expect(created.pinnedResourceIds).toHaveLength(1);
    const persistedCreated = getGroup(f.db, created.id)!;
    expect(persistedCreated.rootFolderId).toBe(created.pinnedResourceIds[0]);
    expect(f.db.pluck<string>('SELECT root_folder_id FROM chat_v2_session_groups WHERE id = ?1', [created.id]))
      .toBe(created.pinnedResourceIds[0]);
    expect(getVfsFolder(vfsDb, created.pinnedResourceIds[0]!, host.ctx.vfsRepo.folders)!.title).toBe('Physics');
    expect(created.defaultRuntimeRootId).toBe('root_valid');
    expect(created.preferredProjectRootPath).toBe('/Users/test/root');
    expect(persistedCreated.name).toBe('Physics');
  });

  it('update_group merges or clears optional fields and archives sessions on request', async () => {
    createGroup(f.db, group('group_edit', 'Old', { description: 'keep', color: '#000' }));
    createSession(f.db, { ...newSession('sess_in_group', 'chat'), groupId: 'group_edit' });
    const updated = await host.invoke<SessionGroup>('chat_v2_update_group', {
      groupId: 'group_edit',
      request: { name: 'New', description: '', color: '#fff', persistStatus: 'archived' },
    });
    expect(updated.name).toBe('New');
    expect(updated.description).toBeUndefined();
    expect(updated.color).toBe('#fff');
    expect(updated.persistStatus).toBe('archived');
    expect(getSession(f.db, 'sess_in_group')!.persistStatus).toBe('archived');

    await expect(host.invoke('chat_v2_update_group', {
      groupId: 'group_edit', request: { defaultRuntimeRootId: '/absolute/path' },
    })).rejects.toBe(new ChatV2Error('Validation',
      'defaultRuntimeRootId must be a runtime root id (workspace / authorized_*), not a filesystem path').toCommandError());
    await expect(host.invoke('chat_v2_update_group', {
      groupId: 'group_edit', request: { defaultRuntimeRootId: 'root_missing' },
    })).rejects.toBe(new ChatV2Error('Validation',
      "defaultRuntimeRootId 'root_missing' is not resolvable on this device: runtime root not found").toCommandError());
  });

  it('update_group recreates root_folder_id when the previous root folder was deleted', async () => {
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', {
      request: { name: 'Calculus' },
    });
    const oldRootId = getGroup(f.db, created.id)!.rootFolderId!;
    expect(oldRootId.startsWith('fld_')).toBe(true);

    vfsDb.run('UPDATE folders SET deleted_at = ?2 WHERE id = ?1', [oldRootId, Date.now()]);

    const updated = await host.invoke<SessionGroup>('chat_v2_update_group', {
      groupId: created.id,
      request: { name: 'Calculus II' },
    });
    const persistedUpdated = getGroup(f.db, created.id)!;
    expect(persistedUpdated.rootFolderId).toBeDefined();
    expect(persistedUpdated.rootFolderId).not.toBe(oldRootId);
    expect(updated.pinnedResourceIds[0]).toBe(persistedUpdated.rootFolderId);
    expect(f.db.pluck<string>('SELECT root_folder_id FROM chat_v2_session_groups WHERE id = ?1', [created.id]))
      .toBe(persistedUpdated.rootFolderId);
  });

  it('synchronizes profiles through create, root repair, archive, restore and permanent deletion', async () => {
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: '生命周期' } });
    const repo = new StudySpaceRepo();
    const root = getGroup(f.db, created.id)!.rootFolderId!;
    expect(repo.getProfile(vfsDb, created.id)?.rootFolderId).toBe(root);
    repo.upsertProfile(vfsDb, { spaceId: created.id, rootFolderId: root, dailyBudgetMinutes: 90, defaultDeckId: 'deck_keep' });
    vfsDb.run('UPDATE folders SET deleted_at = 1 WHERE id = ?1', [root]);
    await host.invoke('chat_v2_update_group', { groupId: created.id, request: { name: '生命周期新' } });
    const repaired = repo.getProfile(vfsDb, created.id)!;
    expect(repaired.rootFolderId).toBe(getGroup(f.db, created.id)!.rootFolderId);
    expect(repaired.rootFolderId).not.toBe(root);
    expect(repaired).toMatchObject({ dailyBudgetMinutes: 90, defaultDeckId: 'deck_keep' });
    repo.addMount(vfsDb, { spaceId: created.id, targetFolderId: repaired.rootFolderId, itemType: 'note', itemId: 'note_external' });
    await host.invoke('chat_v2_archive_group', { groupId: created.id });
    expect(repo.getProfile(vfsDb, created.id)).toBeNull();
    await host.invoke('chat_v2_restore_group', { groupId: created.id });
    expect(repo.getProfile(vfsDb, created.id)).toMatchObject({ dailyBudgetMinutes: 90, defaultDeckId: 'deck_keep' });
    expect(repo.listMounts(vfsDb, { spaceId: created.id })).toHaveLength(1);
    await host.invoke('chat_v2_archive_group', { groupId: created.id });
    await host.invoke('chat_v2_delete_group', { groupId: created.id });
    expect(repo.getProfile(vfsDb, created.id)).toBeNull();
    expect(repo.listMounts(vfsDb, { spaceId: created.id })).toEqual([]);
  });

  it('rejects stale profile, memory and mount writes from another connection until the group is restored', async () => {
    const group = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: '离线窗口' } });
    const repo = new StudySpaceRepo();
    const rootFolderId = group.rootFolderId!;
    const spaceId = group.id;
    const memory = newVfsFolder('Memory', null, null);
    createVfsFolder(vfsDb, memory, host.ctx.vfsRepo.folders);
    const plan = { spaceId, rootFolderId, dailyBudgetMinutes: 80, defaultDeckId: 'old-deck',
      workbenchLayoutPreset: 'freeform_desktop', examDate: '2027-03-20' };
    repo.upsertProfile(vfsDb, plan);
    const input = { spaceId, targetFolderId: rootFolderId, itemType: 'note', itemId: 'note_old' };
    const mount = repo.addMount(vfsDb, input);
    const other = createStorageService({ baseDir: f.root, dataLocalDir: f.root, auditDbPath: null });
    try {
      const second = other.database('vfs');
      expect(repo.getProfile(second, spaceId)).toMatchObject(plan);
      await host.invoke('chat_v2_archive_group', { groupId: spaceId });
      expect(repo.getProfile(second, spaceId)).toBeNull();
      const writes = [
        () => repo.addMount(second, { ...input, itemId: 'note_stale' }),
        () => repo.addMount(second, input),
        () => repo.removeMount(second, { mountId: mount.id }),
        () => repo.removeMount(second, input),
        () => repo.bindMemoryFolder(second, { spaceId, rootFolderId, memoryFolderId: memory.id }),
        () => repo.upsertProfile(second, { spaceId, rootFolderId, dailyBudgetMinutes: 120 }),
      ];
      for (const write of writes) expect.soft(write).toThrow('VALIDATION_ERROR');
      expect(repo.getProfile(vfsDb, spaceId)).toBeNull();
      expect(repo.getProfile(vfsDb, spaceId, true)).toMatchObject({ ...plan, memoryFolderId: null });
      await host.invoke('chat_v2_restore_group', { groupId: spaceId });
      expect(repo.getProfile(second, spaceId)).toMatchObject(plan);
      expect(repo.listMounts(second, { spaceId })).toEqual([mount]);
      expect(repo.removeMount(second, { mountId: mount.id })).toBe(true);
      expect(repo.upsertProfile(second, { spaceId, rootFolderId, dailyBudgetMinutes: 120 }))
        .toMatchObject({ ...plan, dailyBudgetMinutes: 120 });
    } finally {
      other.dispose();
    }
  });

  it('does not update archived group metadata from a stale editor and restores through update_group', async () => {
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: 'Linear algebra' } });
    const update = (request: Record<string, unknown>) =>
      host.invoke<SessionGroup>('chat_v2_update_group', { groupId: created.id, request });
    await update({ persistStatus: 'archived' });
    await expect(update({ name: 'Stale edit' })).rejects.toContain('VALIDATION_ERROR');
    expect(getGroup(f.db, created.id)?.name).toBe('Linear algebra');
    expect(getVfsFolder(vfsDb, created.rootFolderId!, host.ctx.vfsRepo.folders)?.title).toBe('Linear algebra');
    const restored = await update({ persistStatus: 'active' });
    expect(restored.persistStatus).toBe('active');
    expect(new StudySpaceRepo().getProfile(vfsDb, created.id)?.rootFolderId).toBe(created.rootFolderId);
  });

  it('keeps group, sessions and profile aligned on failed archive and restore, then retries', async () => {
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: 'Retry status' } });
    const session = { ...newSession('sess_status', 'chat'), groupId: created.id };
    createSession(f.db, session);
    const repo = new StudySpaceRepo();
    const update = (persistStatus: string) =>
      host.invoke('chat_v2_update_group', { groupId: created.id, request: { persistStatus } });
    const check = (expected: 'active' | 'archived') => {
      expect(getGroup(f.db, created.id)?.persistStatus).toBe(expected);
      expect(getSession(f.db, session.id)?.persistStatus).toBe(expected);
      expect(!!repo.getProfile(vfsDb, created.id)).toBe(expected === 'active');
    };
    for (const next of ['archived', 'active'] as const) {
      f.db.exec(`CREATE TEMP TRIGGER fail_status BEFORE UPDATE OF persist_status ON chat_v2_sessions
        BEGIN SELECT RAISE(ABORT, 'session unavailable'); END`);
      await expect(update(next)).rejects.toBeDefined();
      check(next === 'active' ? 'archived' : 'active');
      f.db.exec('DROP TRIGGER fail_status');
      await update(next);
      check(next);
    }
  });

  it('restores the plan and permits a new memory binding when the previous memory folder was trashed', async () => {
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: '记忆恢复' } });
    const key = { spaceId: created.id, rootFolderId: created.rootFolderId! };
    const repo = new StudySpaceRepo();
    const original = newVfsFolder('Memory', null, null);
    const replacement = newVfsFolder('Replacement', null, null);
    createVfsFolder(vfsDb, original, host.ctx.vfsRepo.folders);
    createVfsFolder(vfsDb, replacement, host.ctx.vfsRepo.folders);
    const plan = { ...key, dailyBudgetMinutes: 100, memoryScope: 'space_isolated', defaultDeckId: 'deck_keep' };
    repo.upsertProfile(vfsDb, { ...plan, memoryFolderId: original.id });
    await host.invoke('chat_v2_archive_group', { groupId: created.id });
    vfsDb.run('UPDATE folders SET deleted_at = 1 WHERE id = ?1', [original.id]);
    await host.invoke('chat_v2_restore_group', { groupId: created.id });
    expect(repo.getProfile(vfsDb, created.id)).toMatchObject({ ...plan, memoryFolderId: original.id });
    expect(repo.upsertProfile(vfsDb, { ...key, examDate: '2027-02-01' })).toMatchObject(plan);
    expect(repo.bindMemoryFolder(vfsDb, { ...key, memoryFolderId: replacement.id }))
      .toMatchObject({ ...plan, examDate: '2027-02-01', memoryFolderId: replacement.id });
    expect(() => repo.upsertProfile(vfsDb, { ...key, memoryFolderId: original.id })).toThrow('FOLDER_NOT_FOUND');
    expect(host.ctx.vfsRepo.folders.folderExists(vfsDb, original.id)).toBe(false);
  });

  it('keeps legacy first-pin roots on archive before provisioning, and rejects a missing explicit replacement', async () => {
    const legacy = newVfsFolder('原始资料', null, null);
    createVfsFolder(vfsDb, legacy, host.ctx.vfsRepo.folders);
    const id = 'group_legacy_archive';
    createGroup(f.db, group(id, '旧空间', { rootFolderId: null, pinnedResourceIds: [legacy.id] }));
    await host.invoke('chat_v2_archive_group', { groupId: id });
    const repo = new StudySpaceRepo();
    expect(() => repo.addMount(vfsDb, {
      spaceId: id, targetFolderId: legacy.id, itemType: 'note', itemId: 'note_old',
    })).toThrow('VALIDATION_ERROR');
    await host.invoke('chat_v2_restore_group', { groupId: id });
    const count = vfsDb.pluck('SELECT COUNT(*) FROM folders');
    await expect(host.invoke('chat_v2_update_group', {
      groupId: id, request: { rootFolderId: 'fld_missing' },
    })).rejects.toContain('VALIDATION_ERROR');
    expect(vfsDb.pluck('SELECT COUNT(*) FROM folders')).toBe(count);
    expect(repo.getProfile(vfsDb, id)?.rootFolderId).toBe(legacy.id);
    expect(getGroup(f.db, id)?.rootFolderId).toBe(legacy.id);
    expect(getVfsFolder(vfsDb, legacy.id, host.ctx.vfsRepo.folders)?.title).toBe('原始资料');
  });

  it('reserves archived mount cleanup for permanent group deletion and keeps the group on cleanup failure', async () => {
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: '保留资料' } });
    const repo = new StudySpaceRepo();
    const spaceId = created.id;
    const mount = repo.addMount(vfsDb, {
      spaceId, targetFolderId: created.rootFolderId!, itemType: 'note', itemId: 'note_lesson',
    });
    await host.invoke('chat_v2_archive_group', { groupId: spaceId });
    expect(repo.deleteProfile(vfsDb, spaceId)).toBe(false);
    expect(repo.listMounts(vfsDb, { spaceId })).toEqual([mount]);
    const purge = () => host.invoke('chat_v2_delete_group', { groupId: spaceId });
    vfsDb.exec(`CREATE TEMP TRIGGER stop_cleanup BEFORE UPDATE ON vfs_space_mounts
      BEGIN SELECT RAISE(ABORT, 'mount unavailable'); END`);
    await expect(purge()).rejects.toBeDefined();
    expect(getGroup(f.db, spaceId)?.persistStatus).toBe('archived');
    expect(repo.listMounts(vfsDb, { spaceId })).toEqual([mount]);
    vfsDb.exec('DROP TRIGGER stop_cleanup');
    await purge();
    expect(repo.listMounts(vfsDb, { spaceId })).toEqual([]);
    expect(getGroup(f.db, spaceId)).toBeNull();
    expect(getVfsFolder(vfsDb, created.rootFolderId!, host.ctx.vfsRepo.folders)?.title).toBe('保留资料');
  });

  it('does not adopt or rename Inbox, or create orphan folders on invalid runtime roots', async () => {
    new StudySpaceRepo().ensureInboxFolder(vfsDb);
    const before = vfsDb.pluck('SELECT COUNT(*) FROM folders');
    await expect(host.invoke('chat_v2_create_group', { request: { name: '无效', defaultRuntimeRootId: 'root_missing' } })).rejects.toBeDefined();
    expect(vfsDb.pluck('SELECT COUNT(*) FROM folders')).toBe(before);
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', { request: { name: '不抢收件箱', pinnedResourceIds: ['fld_inbox'] } });
    expect(getGroup(f.db, created.id)!.rootFolderId).not.toBe('fld_inbox');
    expect(getVfsFolder(vfsDb, 'fld_inbox', host.ctx.vfsRepo.folders)!.title).toBe('Inbox');
    const title = getVfsFolder(vfsDb, created.pinnedResourceIds[0]!, host.ctx.vfsRepo.folders)!.title;
    await expect(host.invoke('chat_v2_update_group', { groupId: created.id, request: { name: '不应改名', defaultRuntimeRootId: 'root_missing' } })).rejects.toBeDefined();
    expect(getVfsFolder(vfsDb, created.pinnedResourceIds[0]!, host.ctx.vfsRepo.folders)!.title).toBe(title);
  });

  it('preserves an explicitly selected nested root folder instead of silently replacing it', () => {
    const parent = newVfsFolder('父目录', null, null);
    const nested = newVfsFolder('嵌套空间', parent.id, null);
    const folders = host.ctx.vfsRepo.folders;
    createVfsFolder(vfsDb, parent, folders);
    createVfsFolder(vfsDb, nested, folders);
    expect(ensureGroupFolder({ version: 1, database: { getConnSafe: () => vfsDb }, folders },
      '嵌套空间', [], nested.id)).toEqual({ rootFolderId: nested.id, pinned: [nested.id] });
    expect(getVfsFolder(vfsDb, nested.id, folders)?.parentId).toBe(parent.id);
  });

  it('accepts and returns explicit rootFolderId through all five AJV-validated group wire commands', async () => {
    const folders = host.ctx.vfsRepo.folders;
    const firstRoot = newVfsFolder('指定根目录', null, null);
    const secondRoot = newVfsFolder('替换根目录', null, null);
    createVfsFolder(vfsDb, firstRoot, folders);
    createVfsFolder(vfsDb, secondRoot, folders);
    const created = await host.invoke<SessionGroup>('chat_v2_create_group', {
      request: { name: '显式空间', rootFolderId: firstRoot.id },
    });
    expect(created.rootFolderId).toBe(firstRoot.id);
    const updated = await host.invoke<SessionGroup>('chat_v2_update_group', {
      groupId: created.id, request: { rootFolderId: secondRoot.id },
    });
    expect(updated.rootFolderId).toBe(secondRoot.id);
    const fetched = await host.invoke<SessionGroup>('chat_v2_get_group', { groupId: created.id });
    expect(fetched.rootFolderId).toBe(secondRoot.id);
    const listed = await host.invoke<SessionGroup[]>('chat_v2_list_groups', {});
    expect(listed.find(group => group.id === created.id)?.rootFolderId).toBe(secondRoot.id);
    await host.invoke('chat_v2_archive_group', { groupId: created.id });
    const restored = await host.invoke<SessionGroup>('chat_v2_restore_group', { groupId: created.id });
    expect(restored.rootFolderId).toBe(secondRoot.id);
    expect(new StudySpaceRepo().getProfile(vfsDb, created.id)?.rootFolderId).toBe(secondRoot.id);
  });
});
