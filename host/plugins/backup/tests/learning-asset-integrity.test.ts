import { dirname, join } from 'node:path';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { regex as nativeRegex } from '../../../platform/native/regex/index.ts';
import paths from '../../../platform/paths/index.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import agentWorkspace from '../../agent-workspace/index.ts';
import notes from '../../notes/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import {
  createBackup, restoreSingleDatabaseToDir, restoreWorkspaceManifestFilesToDir, verifyWithAssets,
} from '../src/backup-manager.ts';
import { saveManifest, sha256File, validateForSlotRestore } from '../src/manifest.ts';
import { createBackupHost, hostBackupRoot, waitForJob } from './helpers.ts';

it('rejects missing pinned-note images and registered workspace databases, preserving a partial safety point', async ({ signal }) => {
  let storage!: ReturnType<typeof createStorageService>;
  const { host } = await createBackupHost({
    storageFactory: baseDir => (storage = createStorageService({ baseDir, dataLocalDir: baseDir })),
  });
  try {
    expect((await storage.migrations.runAll()).success).toBe(true);
    host.ctx.provide('nativeRegex', nativeRegex);
    await host.install(paths, vfsRepos, notes, agentWorkspace);
    const note = await host.invoke<{ id: string }>('notes_create', {
      note: { title: '函数图像', content_md: '画一条切线', tags: [] },
    });
    const saved = await host.invoke<{ absolute_path: string; relative_path: string }>('notes_save_asset', {
      noteId: note.id, base64Data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    });
    await host.invoke('notes_update', { note: { id: note.id, content_md: `![切线](${saved.relative_path})` } });
    const db = storage.database('vfs');
    const versionId = db.pluck<string>("SELECT version_id FROM note_document_revisions WHERE note_id=? AND content_md LIKE '%notes_assets%'", [note.id]);
    expect(versionId).toBeTruthy();
    await host.invoke('notes_history_set_pinned', { noteId: note.id, versionId, pinned: true });
    await host.invoke('notes_update', { note: { id: note.id, content_md: '最终解答没有图片' } });
    const remote = await host.invoke<{ id: string }>('notes_create', {
      note: { title: '外部资料', content_md: '![图](https://example.test/notes_assets/demo.png)', tags: [] },
    });
    // Old indexes incorrectly also stored an alias for each external URL.
    db.run('UPDATE note_document_revisions SET asset_refs_json=? WHERE note_id=?', [
      JSON.stringify([{ kind: 'notes_asset', value: 'notes_assets/demo.png' }]), remote.id,
    ]);
    const workspace = host.ctx.agentWorkspace.createWorkspace('study_session_1', '复习记录');
    host.ctx.agentWorkspace.closeWorkspace(workspace.id);
    const workspacePath = `workspaces/ws_${workspace.id}.db`;
    const context = { ctx: host.ctx, backupRoot: hostBackupRoot(host), activeDir: storage.locations.activeDir, baseDir: host.app.dataDir };
    const snapshot = async (safety = false) => createBackup(context, {
      includeAssets: true, ...(safety ? { backupIdSuffix: 'pre_restore' } : { requireFull: true }),
    });
    const nested = join(context.activeDir, 'workspaces', '课程资料', 'ws_例题.db');
    mkdirSync(dirname(nested), { recursive: true });
    writeFileSync(nested, 'a lesson attachment, not a workspace database');
    const valid = await snapshot();
    expect(valid.snapshot_kind).toBe('full');
    expect(valid.files.some(file => file.path === workspacePath)).toBe(true);
    expect(valid.assets?.files.some(file => file.original_path === saved.relative_path)).toBe(true);
    expect(readFileSync(join(context.backupRoot, valid.backup_id, 'assets/workspaces/课程资料/ws_例题.db'), 'utf8'))
      .toContain('lesson attachment');
    const managed = [
      [saved.absolute_path, saved.relative_path, 'asset-root:notes_assets'],
      [join(context.activeDir, workspacePath), workspacePath, 'workspaces-root'],
    ] as const;
    for (const [source, relative, domain] of managed) {
      const unavailable = join(context.baseDir, 'unavailable');
      renameSync(source, unavailable);
      try {
        await expect(snapshot(), relative).rejects.toThrow(relative);
        const safety = await snapshot(true);
        expect(safety.snapshot_kind).toBe('partial_overlay');
        expect(safety.coverage!.domains[domain]!.status).toBe('failed');
      } finally { renameSync(unavailable, source); }
    }
    // A v3 archive can have valid hashes and complete coverage, yet redirect
    // an image away from the exact path used by the pinned history.
    const manifestFile = join(context.backupRoot, valid.backup_id, 'manifest.json');
    const misplaced = structuredClone(valid);
    misplaced.assets!.files.find(file => file.original_path === saved.relative_path)!.original_path += '.other';
    validateForSlotRestore(misplaced);
    saveManifest(manifestFile, misplaced);
    try {
      const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: valid.backup_id });
      const restore = await waitForJob(host, job_id, signal);
      expect(restore.status).toBe('failed');
      expect((restore.result as { error: string }).error).toContain(saved.relative_path);
      expect(readFileSync(saved.absolute_path)).toHaveLength(68);
    } finally { saveManifest(manifestFile, valid); }
    expect((await verifyWithAssets(host.ctx, context.backupRoot, valid)).isValid).toBe(true);
  } finally {
    await host.dispose();
    storage.dispose();
  }
}, 60_000);

it.each(['workspace', 'vfs'])('detects same-size changes to a verified %s before the candidate slot is accepted', async kind => {
  let storage!: ReturnType<typeof createStorageService>;
  const { host } = await createBackupHost({
    storageFactory: baseDir => (storage = createStorageService({ baseDir, dataLocalDir: baseDir })),
  });
  try {
    expect((await storage.migrations.runAll()).success).toBe(true);
    host.ctx.provide('nativeRegex', nativeRegex);
    await host.install(paths, vfsRepos, notes, agentWorkspace);
    const workspace = host.ctx.agentWorkspace.createWorkspace('study_session_1', '实验甲');
    host.ctx.agentWorkspace.closeWorkspace(workspace.id);
    const relative = 'workspaces/ws_' + workspace.id + '.db';
    await host.invoke('notes_create', { note: { title: '实验甲', content_md: '内容甲', tags: [] } });
    const context = { ctx: host.ctx, backupRoot: hostBackupRoot(host), activeDir: storage.locations.activeDir, baseDir: host.app.dataDir };
    const valid = await createBackup(context, { includeAssets: true, requireFull: true });
    expect((await verifyWithAssets(host.ctx, context.backupRoot, valid)).isValid).toBe(true);
    const root = join(context.backupRoot, valid.backup_id);
    const target = join(context.baseDir, 'restore-candidate');
    const file = valid.files.find(file => file.path === (kind === 'workspace' ? relative : 'vfs.db'))!;
    const archive = join(root, file.path);
    const changed = storage.openFile(archive);
    try {
      if (kind === 'workspace') changed.exec("UPDATE workspace SET name='实验乙'");
      else changed.exec("UPDATE notes SET title='实验乙' WHERE title='实验甲'");
    } finally { storage.close(changed); }
    expect(statSync(archive).size).toBe(file.size);
    expect(sha256File(archive, file.size)).not.toBe(file.sha256);
    const restore = kind === 'workspace'
      ? restoreWorkspaceManifestFilesToDir(host.ctx, valid, root, target)
      : restoreSingleDatabaseToDir(host.ctx, 'vfs', root, target);
    await expect(restore).rejects.toThrow('SHA-256');
  } finally {
    await host.dispose();
    storage.dispose();
  }
}, 60_000);

it('requires the registered owner even when its archived SQLite size and checksum are correct', async () => {
  let storage!: ReturnType<typeof createStorageService>;
  const { host } = await createBackupHost({
    storageFactory: baseDir => (storage = createStorageService({ baseDir, dataLocalDir: baseDir })),
  });
  try {
    expect((await storage.migrations.runAll()).success).toBe(true);
    host.ctx.provide('nativeRegex', nativeRegex);
    await host.install(paths, vfsRepos, notes, agentWorkspace);
    const workspace = host.ctx.agentWorkspace.createWorkspace('study_session_1', '历史课程');
    host.ctx.agentWorkspace.closeWorkspace(workspace.id);
    const context = { ctx: host.ctx, backupRoot: hostBackupRoot(host), activeDir: storage.locations.activeDir, baseDir: host.app.dataDir };
    const relative = 'workspaces/ws_' + workspace.id + '.db';
    const path = join(context.activeDir, relative);
    const replace = (owner: string | null) => {
      const db = storage.openFile(path);
      try {
        db.exec('PRAGMA foreign_keys=OFF');
        if (owner) db.run('UPDATE workspace SET id=?', [owner]);
        else db.exec('DELETE FROM workspace');
      } finally { storage.close(db); }
    };
    for (const owner of ['other', null]) {
      replace(owner);
      await expect(createBackup(context, { includeAssets: true, requireFull: true })).rejects.toThrow(relative);
      const safety = await createBackup(context, { includeAssets: true, backupIdSuffix: 'pre_restore' });
      expect(safety.snapshot_kind).toBe('partial_overlay');
      expect(safety.coverage!.domains['workspaces-root']!.status).toBe('failed');
    }
  } finally {
    await host.dispose();
    storage.dispose();
  }
}, 60_000);
