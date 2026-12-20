import { expect, test, type Page } from '@playwright/test';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import { spawnStatefulDav } from '../../host/plugins/sync-providers/tests/fake_dav_store.ts';
import type { NoteItem } from '../../contracts/ipc/generated/L10-notes.ts';
import type { VfsAttachmentContentResult, VfsUploadAttachmentResult } from '../../contracts/ipc/generated/L13-vfs-api.ts';
import type { FsrsDueCard, FsrsRateResult, FsrsUndoableReview } from '../../contracts/ipc/generated/L15-review-analytics.ts';
import type { ApkgImportResult } from '../../contracts/ipc/generated/L16-anki.ts';
import type { BackupJobResultPayload, BackupJobStartResponse, BackupJobSummary } from '../../contracts/ipc/generated/L21-backup-governance.ts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

// Use the production WebDAV client, including the E2EE claim and the manifest, over HTTP.
// Keep the DAV path in the proxy target so PROPFIND hrefs match the configured endpoint.
async function mobileOrigin(baseURL: string, refuseRecordPut?: () => boolean) {
  const dav = await spawnStatefulDav({ root: 'dav/profile' });
  const proxy = createServer((incoming, outgoing) => {
    const path = incoming.url ?? '/';
    if (incoming.method === 'PUT' && path.startsWith('/dav/profile/data_governance/changes/') && refuseRecordPut?.()) {
      incoming.resume();
      outgoing.writeHead(403);
      outgoing.end('Record publication refused');
      return;
    }
    const target = path.startsWith('/dav/') ? dav.endpoint + path.slice(1) : baseURL + path;
    const relay = request(target, { method: incoming.method, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode!, response.headers);
      response.pipe(outgoing);
    });
    relay.on('error', () => { outgoing.writeHead(502); outgoing.end(); });
    incoming.pipe(relay);
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const profile = { provider: 'webdav', webdav: { endpoint: origin + '/dav/', username: 'student' }, root: 'profile', allow_insecure: true };
  return {
    config: { ...profile, webdav: { ...profile.webdav, password: '' } },
    async boot(page: Page) {
      await page.goto(origin + '/index.html?diagnostics=1');
      await ready(page);
      await invoke(page, 'cloud_config_publish', {
        config: profile, credentials: { webdavPassword: 'testcredential', encryptionPassword: 'Mobile-test!2026-private' },
      });
    },
    async close() {
      proxy.close();
      proxy.closeAllConnections();
      await dav.close();
    },
  };
}

async function ready(page: Page) {
  await page.waitForFunction(() => document.body.dataset.ready !== undefined);
  expect(await page.evaluate(() => document.body.dataset.ready), await page.locator('body').innerText()).toBe('true');
}

function invoke<T>(page: Page, name: string, args: Record<string, unknown> = {}) {
  return page.evaluate(async ({ name, args }) => (await globalThis.__dstuMobile!).invoke<T>(name, args), { name, args });
}

function settledJob(page: Page, jobId: string) {
  return page.evaluate(async jobId => {
    const app = await globalThis.__dstuMobile!;
    for (;;) {
      const state = await app.invoke<BackupJobSummary>('data_governance_get_backup_job', { jobId });
      if (state.result) return state;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }, jobId);
}

async function job(page: Page, command: string, args: Record<string, unknown>) {
  const { job_id: jobId } = await invoke<BackupJobStartResponse>(page, command, args);
  const result = (await settledJob(page, jobId)).result!;
  expect(result.success, result.error ?? result.message ?? command).toBe(true);
  return result as BackupJobResultPayload & { stats: { backup_id: string; pre_restore_backup?: string } };
}

async function restore(page: Page, backupId: string) {
  const [result] = await Promise.all([
    job(page, 'data_governance_restore_backup', { backupId }), page.waitForEvent('load'),
  ]);
  expect(result.requires_restart).toBe(true);
  await ready(page);
  return result;
}

test('a stale window cannot use a different saved WebDAV profile after a Worker restart', async ({ page, baseURL }) => {
  const cloud = await mobileOrigin(baseURL!);
  try {
    await cloud.boot(page);
    const stale = { ...cloud.config, root: 'old-profile' };
    await page.reload();
    await ready(page);
    const results = await page.evaluate(async config => {
      const { invoke } = await globalThis.__dstuMobile!;
      return Promise.all([
        invoke('cloud_sync_get_status', { config }),
        invoke('cloud_sync_list_versions', { config }),
        invoke('data_governance_repo_check', { cloudConfig: config }),
      ].map(call => call.then(() => 'unexpected success', error => JSON.stringify(error))));
    }, stale);
    for (const result of results) expect(result).toContain('E_CLOUD_CONFIG_TARGET_CHANGED');
    await expect(invoke(page, 'cloud_sync_list_versions', { config: cloud.config })).resolves.toEqual([]);
    await expect(invoke(page, 'cloud_sync_list_versions', { config: {} })).resolves.toEqual([]);
  } finally { await cloud.close(); }
});

test('clearing and re-adding the same address invalidates confirmations across a Worker restart', async ({ page, baseURL }) => {
  const cloud = await mobileOrigin(baseURL!);
  try {
    await cloud.boot(page);
    const { config } = await invoke<{ config: Record<string, unknown> }>(page, 'cloud_config_ssot_get');
    const { generation } = await invoke<{ generation: number }>(page, 'secure_get_cloud_credentials', { includeGeneration: true });
    expect(generation).toBeGreaterThan(0);
    const expected = { config, generation };
    await invoke(page, 'cloud_config_ssot_clear', { expected });
    await page.reload();
    await ready(page);
    await expect(invoke(page, 'secure_get_cloud_credentials')).resolves.toMatchObject({
      webdavPasswordConfigured: false, encryptionPasswordConfigured: false,
    });
    const next = await invoke<{ generation: number }>(page, 'cloud_config_publish', {
      config, credentials: { webdavPassword: 'new-password', encryptionPassword: 'different-archive-password' },
      expected: {},
    });
    expect(next.generation).toBeGreaterThan(generation);
    const results = await page.evaluate(async expected => {
      const { invoke } = await globalThis.__dstuMobile!;
      return Promise.all([
        invoke('cloud_config_publish', { config: expected.config, credentials: { webdavPassword: 'stale' }, expected }),
        invoke('secure_clear_cloud_encryption_password', { expected }),
        invoke('cloud_config_ssot_clear', { expected }),
      ].map(call => call.then(() => 'unexpected success', error => JSON.stringify(error))));
    }, expected);
    for (const result of results) expect(result).toContain('E_CLOUD_CONFIG_TARGET_CHANGED');
    await expect(invoke(page, 'secure_get_cloud_credentials', { includeGeneration: true })).resolves.toMatchObject({
      generation: next.generation, webdavPasswordConfigured: true, encryptionPasswordConfigured: true,
    });
    await expect(invoke(page, 'cloud_config_ssot_get')).resolves.toMatchObject({ config });
  } finally { await cloud.close(); }
});

test('stored passwords follow the published account across restarts, directory tests and device pairing', async ({ page, browser, baseURL }) => {
  const cloud = await mobileOrigin(baseURL!);
  const receiver = await browser.newPage();
  try {
    await cloud.boot(page);
    await cloud.boot(receiver);
    const { endpoint, username } = cloud.config.webdav;
    const original = { provider: 'webdav', webdav: { endpoint, username }, root: 'profile' };
    const next = { ...original, webdav: { endpoint, username: 'another' } };
    const pair = { pin: '284130', includeCloudConfig: true, includeLlmKeys: false, includeSyncPrefs: false };
    await invoke(page, 'secure_clear_cloud_encryption_password');
    const { pairingCode } = await invoke<{ pairingCode: string }>(page, 'data_governance_create_pairing_code', pair);
    await invoke(receiver, 'cloud_config_publish', { config: next, credentials: { webdavPassword: 'second-account' } });
    await receiver.reload();
    await ready(receiver);
    const rejected = await receiver.evaluate(async config => {
      const { invoke } = await globalThis.__dstuMobile!;
      return Promise.all([
        invoke('cloud_config_publish', { config, credentials: { webdavPassword: '   ' } }),
        invoke('cloud_config_ssot_save', { config }),
        invoke('cloud_config_test_connection_draft', { config, credentials: {}, useStoredProviderCredential: true }),
      ].map(p => p.then(() => 'unexpected success', error => JSON.stringify(error))));
    }, original);
    for (const response of rejected) expect(response).toContain('E_CLOUD_CREDENTIAL_TARGET_CHANGED');
    await expect(invoke(receiver, 'cloud_config_ssot_get')).resolves.toMatchObject({ config: next });
    await expect(invoke(receiver, 'cloud_config_test_connection_draft', {
      config: { ...next, root: 'new-folder' }, credentials: {}, useStoredProviderCredential: true,
    })).resolves.toMatchObject({ ok: true });
    await expect(invoke(receiver, 'cloud_config_ssot_get')).resolves.toMatchObject({ config: next });
    await invoke(receiver, 'data_governance_apply_pairing_code', { pairingCode, pin: pair.pin });
    await receiver.reload();
    await ready(receiver);
    await expect(invoke(receiver, 'cloud_config_ssot_get')).resolves.toMatchObject({ config: original });
    await expect(invoke(receiver, 'secure_get_cloud_credentials')).resolves.toMatchObject({
      webdavPasswordConfigured: true, encryptionPasswordConfigured: false,
    });
    await expect(invoke(receiver, 'cloud_sync_list_versions', { config: cloud.config })).resolves.toEqual([]);
  } finally {
    await receiver.close();
    await cloud.close();
  }
});

test('a password rotation between ZIP export and upload cannot publish a mixed-key cloud backup', async ({ page, baseURL }) => {
  const cloud = await mobileOrigin(baseURL!);
  try {
    await cloud.boot(page);
    const { config } = await invoke<{ config: Record<string, unknown> }>(page, 'cloud_config_ssot_get');
    const { generation } = await invoke<{ generation: number }>(page, 'secure_get_cloud_credentials', { includeGeneration: true });
    const backup = await job(page, 'data_governance_run_backup', { backupType: 'full', includeAssets: true });
    const request = { backupId: backup.stats.backup_id, forCloudUpload: true, useStoredCloudEncryptionPassword: true };
    const exported = await job(page, 'data_governance_export_zip', { ...request, expectedCloudGeneration: generation });
    expect(exported.stats).toMatchObject({ encrypted: true, restorable: true });
    const changed = await invoke<{ generation: number }>(page, 'cloud_config_publish', {
      config, credentials: { encryptionPassword: 'changed-archive-password' }, expected: { config, generation },
    });
    const zipPath = exported.resolved_path!;
    const errors = await page.evaluate(async ({ request, generation, zipPath, config }) => {
      const { invoke } = await globalThis.__dstuMobile!;
      return Promise.all([
        invoke('data_governance_export_zip', { ...request, expectedCloudGeneration: generation }),
        invoke('cloud_sync_upload', { config, zipPath, recoveryKind: 'disaster_recovery' }),
      ].map(call => call.then(() => 'unexpected success', error => JSON.stringify(error))));
    }, { request, generation, zipPath, config: cloud.config });
    for (const error of errors) expect(error).toContain('E_CLOUD_CONFIG_TARGET_CHANGED');
    await expect(invoke(page, 'cloud_sync_release_transfer', { path: zipPath })).resolves.toBe(false);
    await expect(invoke(page, 'cloud_sync_list_versions', { config: cloud.config })).resolves.toEqual([]);
    const retry = await job(page, 'data_governance_export_zip', { ...request, expectedCloudGeneration: changed.generation });
    const { version } = await invoke<{ version: { id: string } }>(page, 'cloud_sync_upload', {
      config: cloud.config, zipPath: retry.resolved_path, recoveryKind: 'disaster_recovery',
    });
    const downloaded = await invoke<{ localPath: string }>(page, 'cloud_sync_download', {
      config: cloud.config, versionId: version.id, localDir: '/deep-student/backups/cloud-downloads', forImport: true,
    });
    const imported = await job(page, 'data_governance_import_zip', { zipPath: downloaded.localPath, useStoredCloudEncryptionPassword: true });
    expect(imported.stats).toMatchObject({ restorable: true, database_count: 4 });
  } finally { await cloud.close(); }
});

test('an encrypted WebDAV backup restores notes, attachments and Anki reviews to a fresh profile with a reversible cutover', async ({ page, browser, baseURL }) => {
  const cloud = await mobileOrigin(baseURL!);
  const target = await browser.newPage();
  try {
    await cloud.boot(page);
    const sourceDevice = await invoke<string>(page, 'cloud_sync_get_device_id');
    const appVersion = await invoke<string>(page, 'get_app_version');
    expect(appVersion).toBe(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);
    const ui = { 'deep-student.skill-trust-overrides': 'source grant', 'dstu-auto-sync': 'on', essay_draft_mobile: '作文草稿' };
    await invoke(page, 'save_webview_settings', { settings: ui });
    await invoke(page, 'save_setting', { key: 'webview.localstorage.backup', value: JSON.stringify(ui) });
    await invoke(page, 'save_setting', { key: 'skill.ui.trust_overrides', value: 'source grant' });
    await invoke(page, 'save_setting', { key: 'sync.include_plugins', value: 'true' });
    await invoke(page, 'save_setting', { key: 'sync.merge_strategy', value: 'use_cloud' });
    await invoke(page, 'save_setting', { key: 'skill.ui.favorites', value: 'favorite' });
    const note = await invoke<NoteItem>(page, 'notes_create', { note: { title: '物理', content_md: '牛顿第二定律 F=ma', tags: ['课堂笔记'] } });
    const image = await invoke<VfsUploadAttachmentResult>(page, 'vfs_upload_attachment', {
      params: { name: '例题.png', mimeType: 'image/png', base64Content: png },
    });
    const asset = await invoke<{ relative_path: string }>(page, 'notes_save_asset', { noteId: note.id, base64Data: 'data:image/png;base64,' + png });
    const chooser = page.waitForEvent('filechooser');
    const picking = page.evaluate(async () => {
      const { invoke } = await globalThis.__dstuMobile!;
      const path = await invoke<string>('plugin:dialog|open', { options: { multiple: false } });
      return invoke<ApkgImportResult>('import_apkg_to_library', { path });
    });
    await (await chooser).setFiles(fileURLToPath(new URL('../../host/plugins/anki/tests/fixtures/official-26.11.apkg', import.meta.url)));
    expect(await picking).toMatchObject({ importedCards: 5, mediaImported: 2 });
    const media = async (device: Page) => Promise.all(['呼吸 光.png', '光反应.wav'].map(path => invoke<string>(device, 'read_anki_media', { path })));
    const originalMedia = await media(page);
    const due = await invoke<FsrsDueCard[]>(page, 'fsrs_get_due', { limit: 10 });
    const reverse = due.find(card => card.front === '三碳化合物' && card.back === 'C3')!;
    const rating = await invoke<FsrsRateResult>(page, 'fsrs_rate', { cardStateId: reverse.id, rating: 3, durationMs: 1350 });
    const backup = await job(page, 'data_governance_backup_tiered', {
      tiers: ['core', 'important', 'rebuildable', 'large_assets'], includeAssets: true, maxAssetSize: Number.MAX_SAFE_INTEGER,
    });
    expect(backup.stats).toMatchObject({ restorable: true, recovery_kind: 'disaster_recovery' });
    const backupId = backup.stats.backup_id;
    expect(await invoke(page, 'data_governance_auto_verify_latest_backup')).toMatchObject({ backup_id: backupId, is_valid: true });
    const zipPath = `/deep-student/tmp/backups/cloud-${backupId}.zip`;
    const exported = await job(page, 'data_governance_export_zip', { backupId, outputPath: zipPath, useStoredCloudEncryptionPassword: true });
    expect(exported.stats).toMatchObject({ encrypted: true, restorable: true });
    const uploaded = await invoke<{ version: { id: string; appVersion: string } }>(page, 'cloud_sync_upload', {
      config: cloud.config, zipPath, recoveryKind: 'disaster_recovery', appVersion,
    });

    expect(uploaded.version.appVersion).toBe(appVersion);
    await cloud.boot(target);
    const oldDevice = await invoke<string>(target, 'cloud_sync_get_device_id');
    expect(oldDevice).not.toBe(sourceDevice);
    const before = await invoke<NoteItem>(target, 'notes_create', { note: { title: '本地笔记', content_md: '恢复前的版本' } });
    const download = await invoke<{ localPath: string }>(target, 'cloud_sync_download', {
      config: cloud.config, versionId: uploaded.version.id, localDir: '/deep-student/backups/cloud-downloads',
    });
    const imported = await job(target, 'data_governance_import_zip', { zipPath: download.localPath, useStoredCloudEncryptionPassword: true });
    expect(imported.stats).toMatchObject({ restorable: true, database_count: 4 });
    // "Restore later" must leave a usable entry even after a worker shutdown and restart.
    await target.evaluate(async () => (await globalThis.__dstuMobile!).shutdown());
    await target.reload();
    await ready(target);
    const importedId = imported.stats.backup_id;
    expect(importedId).toMatch(/^import_/);
    expect(await invoke(target, 'data_governance_get_backup_list')).toMatchObject([
      { path: importedId, backup_type: 'full', restorable: true, recovery_kind: 'disaster_recovery' },
    ]);
    expect(await invoke(target, 'data_governance_verify_backup', { backupId: importedId })).toMatchObject({ is_valid: true });
    const forwarded = await job(target, 'data_governance_export_zip', {
      backupId: importedId, outputPath: '/deep-student/tmp/backups/forwarded.zip', useStoredCloudEncryptionPassword: true,
    });
    expect(forwarded.stats).toMatchObject({ restorable: true, encrypted: true });
    // The recipient switches to a different account. Restoring study data must never
    // silently retarget the next sync or use the original device's upload authorization.
    const recipientPassword = 'Recipient-only-53!Backup';
    await invoke(target, 'save_setting', { key: 'sync.include_skills', value: 'true' });
    await invoke(target, 'save_setting', { key: 'sync.merge_strategy', value: 'keep_local' });
    await invoke(target, 'cloud_config_publish', {
      config: { ...cloud.config, root: '目标账户', webdav: { endpoint: cloud.config.webdav.endpoint, username: 'recipient' } },
      credentials: { webdavPassword: 'recipient-secret', encryptionPassword: recipientPassword },
    });
    // An automatic cloud cutover belongs to the account that initiated it.
    // The imported local copy remains available for a new, explicit restore.
    const stale = await invoke<BackupJobStartResponse>(target, 'data_governance_restore_backup', {
      backupId: imported.stats.backup_id, cloudConfig: cloud.config,
    });
    expect(await settledJob(target, stale.job_id)).toMatchObject({
      status: 'failed', message: expect.stringContaining('E_CLOUD_CONFIG_TARGET_CHANGED'),
    });
    expect(await invoke(target, 'cloud_sync_get_device_id')).toBe(oldDevice);
    expect(await invoke(target, 'notes_get', { id: before.id })).toMatchObject({ content_md: before.content_md });
    await target.evaluate(() => localStorage.setItem('dstu-auto-sync', JSON.stringify({
      version: 2, state: { enabled: true, intervalPreset: '6h', lastRunAtMs: 5 },
    })));
    const activated = await restore(target, imported.stats.backup_id);
    expect(await target.evaluate(() => JSON.parse(localStorage.getItem('dstu-auto-sync')!))).toMatchObject({
      state: { enabled: false, intervalPreset: '6h', lastRunAtMs: null },
    });
    expect(await invoke(target, 'cloud_config_ssot_get')).toMatchObject({ configured: true, root: '目标账户', config: { webdav: { username: 'recipient' } } });
    expect(await invoke(target, 'secure_get_cloud_credentials')).toMatchObject({ webdavPasswordConfigured: true, encryptionPasswordConfigured: true });
    expect(await invoke(target, 'get_setting', { key: 'skill.ui.trust_overrides' })).toBeNull();
    expect(await invoke(target, 'get_setting', { key: 'sync.include_plugins' })).toBe('false');
    expect(await invoke(target, 'get_setting', { key: 'sync.include_skills' })).toBe('true');
    expect(await invoke(target, 'get_setting', { key: 'sync.merge_strategy' })).toBe('keep_local');
    expect(await invoke(target, 'get_setting', { key: 'skill.ui.favorites' })).toBe('favorite');
    expect(await invoke(target, 'load_webview_settings')).toEqual({ exists: true, settings: { essay_draft_mobile: '作文草稿' } });
    expect(JSON.parse(await invoke<string>(target, 'get_setting', { key: 'webview.localstorage.backup' }))).toEqual({ essay_draft_mobile: '作文草稿' });
    const newDevice = await invoke<string>(target, 'cloud_sync_get_device_id');
    expect([oldDevice, sourceDevice]).not.toContain(newDevice);
    expect(await invoke(target, 'data_governance_get_pending_breakdown')).toMatchObject({ total_pending_changes: 0 });
    expect(await invoke(target, 'notes_get', { id: note.id })).toMatchObject({ content_md: note.content_md, tags: note.tags });
    expect(await invoke<VfsAttachmentContentResult>(target, 'vfs_get_attachment_content', { attachmentId: image.sourceId }))
      .toMatchObject({ found: true, content: png });
    expect(await invoke(target, 'notes_list_assets', { noteId: note.id })).toContainEqual(expect.objectContaining({ relative_path: asset.relative_path }));
    expect(await media(target)).toEqual(originalMedia);
    expect(await invoke<FsrsUndoableReview>(target, 'fsrs_get_last_undoable_review')).toMatchObject({
      reviewLogId: rating.logId, cardStateId: rating.cardState.id, rating: 3,
    });
    expect(await invoke(target, 'notes_delete_asset', { relativePath: asset.relative_path })).toBe(true);
    // Force a durable write barrier and a clean reboot. A normal boot must not reset sync state again.
    const recipient = await job(target, 'data_governance_run_backup', { backupType: 'full', includeAssets: true });
    const recipientZip = '/deep-student/tmp/backups/recipient.zip';
    await job(target, 'data_governance_export_zip', { backupId: recipient.stats.backup_id, outputPath: recipientZip, useStoredCloudEncryptionPassword: true });
    expect((await job(target, 'data_governance_import_zip', { zipPath: recipientZip, password: recipientPassword })).stats).toMatchObject({ restorable: true });
    await target.evaluate(async () => (await globalThis.__dstuMobile!).shutdown());
    await target.reload();
    await ready(target);
    expect(await invoke(target, 'cloud_sync_get_device_id')).toBe(newDevice);
    expect(await invoke(target, 'notes_list_assets', { noteId: note.id })).toEqual([]);
    const safetyId = activated.stats.pre_restore_backup!.split('/').pop()!.replace(/\.zip$/, '');
    await invoke(target, 'cloud_config_ssot_clear');
    await restore(target, safetyId);
    expect(await invoke(target, 'cloud_config_ssot_get')).toEqual({ configured: false });
    expect(await invoke(target, 'secure_get_cloud_credentials')).toMatchObject({ webdavPasswordConfigured: false, encryptionPasswordConfigured: false });
    expect(await invoke(target, 'notes_get', { id: before.id })).toMatchObject({ content_md: before.content_md });
  } finally {
    await target.close();
    await cloud.close();
  }
});

test('mobile ZIP delivery honors the trash switch and produces standalone readable databases', async ({ page, baseURL }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined }));
  await page.goto(baseURL + '/index.html?diagnostics=1');
  await ready(page);
  const remove = await invoke<NoteItem>(page, 'notes_create', { note: { title: 'TRASH_ZIP_TITLE', content_md: 'TRASH_ZIP_CONTENT' } });
  const keep = await invoke<NoteItem>(page, 'notes_create', { note: { title: '数学', content_md: 'KEEP_ZIP_CONTENT' } });
  const asset = (id: string) => invoke<{ relative_path: string }>(page, 'notes_save_asset', { noteId: id, base64Data: 'data:image/png;base64,' + png });
  const removed = await asset(remove.id);
  const retained = await asset(keep.id);
  expect(await invoke(page, 'notes_delete', { id: remove.id })).toBe(true);
  const backup = await job(page, 'data_governance_run_backup', { backupType: 'full', includeAssets: true });
  // The second export uses the very same local recovery point, including its original trash.
  for (const excludeTrash of [true, false]) {
    const [download, exported] = await Promise.all([
      page.waitForEvent('download'),
      job(page, 'data_governance_export_zip', { backupId: backup.stats.backup_id, compressionLevel: 6,
        ...(excludeTrash ? {} : { excludeTrash: false }) }),
    ]);
    expect(exported.stats).toMatchObject({ delivery: 'download', restorable: false });
    const path = await download.path();
    const zip = await JSZip.loadAsync(readFileSync(path));
    const manifest = await zip.file('manifest.json')!.async('string');
    const filename = `assets/${removed.relative_path}`;
    expect(Boolean(zip.file(filename))).toBe(!excludeTrash);
    expect(manifest).toContain(retained.relative_path);
    expect(manifest.includes(filename)).toBe(!excludeTrash);
    expect(await zip.file(`assets/${retained.relative_path}`)!.async('base64')).toBe(png);
    const bytes = await zip.file('vfs.db')!.async('nodebuffer');
    for (const marker of ['TRASH_ZIP_TITLE', 'TRASH_ZIP_CONTENT']) expect(bytes.includes(marker)).toBe(!excludeTrash);
    expect(bytes.includes('KEEP_ZIP_CONTENT')).toBe(true);
    const db = new Database(bytes);
    try {
      expect(db.pragma('quick_check', { simple: true })).toBe('ok');
      expect(db.prepare('SELECT count(*) FROM notes WHERE deleted_at IS NOT NULL').pluck().get()).toBe(excludeTrash ? 0 : 1);
    } finally { db.close(); }
    const picker = page.waitForEvent('filechooser');
    const importing = job(page, 'data_governance_import_zip', { zipPath: 'mobile-picker:' });
    await (await picker).setFiles(path);
    const imported = await importing;
    expect(imported.stats).toMatchObject({ restorable: false, database_count: 4 });
    const backupId = imported.stats.backup_id;
    expect(await invoke(page, 'data_governance_get_backup_list')).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: backupId, backup_type: 'tiered', restorable: false }),
    ]));
    expect(await invoke(page, 'data_governance_verify_backup', { backupId })).toMatchObject({ is_valid: true });
    expect(await invoke(page, 'data_governance_delete_backup', { backupId })).toBe(true);
    expect(await invoke(page, 'data_governance_get_backup_list')).toMatchObject([{ path: backup.stats.backup_id, restorable: true }]);
  }
});

test('a tiered backup restores the original inline image answer and its submission after a Worker restart', async ({ page, baseURL }) => {
  await page.goto(baseURL + '/index.html?diagnostics=1');
  await ready(page);
  const exam = await invoke<{ id: string; sourceId?: string }>(page, 'dstu_create', {
    path: '/', options: { type: 'exam', name: '代数手写错题' },
  });
  const image = await invoke<VfsUploadAttachmentResult>(page, 'vfs_upload_attachment', {
    params: { name: '手写答案.png', mimeType: 'image/png', base64Content: png },
  });
  const question = await invoke<{ id: string }>(page, 'qbank_create_question', { params: {
    exam_id: exam.sourceId ?? exam.id, card_id: null, question_label: null, content: '1+1=?', answer: 'A',
    options: [{ key: 'A', content: '2' }, { key: 'B', content: '3' }], explanation: '基础加法',
    question_type: 'single_choice', difficulty: 'easy', tags: ['算术'], source_type: 'manual',
    source_ref: null, images: null, parent_id: null,
  } });
  const answer = JSON.stringify({ type: 'image_answer', text: 'A',
    images: [{ id: image.sourceId, hash: image.resourceHash, name: '手写答案.png', mime: 'image/png' }] });
  const submission = await invoke<{ submission_id: string }>(page, 'qbank_submit_answer', { request: {
    question_id: question.id, user_answer: answer, client_request_id: 'backup-inline-test', is_correct_override: true,
  } });
  const backup = await job(page, 'data_governance_backup_tiered', {
    tiers: ['core', 'important', 'rebuildable', 'large_assets'], includeAssets: true, maxAssetSize: Number.MAX_SAFE_INTEGER,
  });
  await restore(page, backup.stats.backup_id);
  expect(await invoke(page, 'qbank_get_question', { questionId: question.id })).toMatchObject({ user_answer: answer });
  expect(await invoke(page, 'qbank_get_submissions', { questionId: question.id }))
    .toContainEqual(expect.objectContaining({ id: submission.submission_id, user_answer: answer }));
  for (const attachmentId of [image.sourceId, 'att_legacy_missing']) {
    expect(await invoke(page, 'vfs_get_attachment_content', { attachmentId, expectedImageHash: image.resourceHash }))
      .toMatchObject({ found: true, content: png });
  }
  expect(await invoke(page, 'vfs_get_attachment_content', { attachmentId: image.sourceId, expectedImageHash: 'a'.repeat(64) }))
    .toMatchObject({ found: false });
});

test('picker cancellation releases the backup lock, protects account settings and permits retry', async ({ page, baseURL }) => {
  await page.goto(baseURL + '/index.html?diagnostics=1');
  await ready(page);
  const picker = page.waitForEvent('filechooser');
  const importing = await invoke<BackupJobStartResponse>(page, 'data_governance_import_zip', { zipPath: 'mobile-picker:' });
  const chooser = await picker;
  try {
    const maintenance = await invoke<{ current_operation: { operation_id: string; kind: string } }>(
      page, 'data_governance_get_maintenance_status', {},
    );
    expect(maintenance.current_operation).toMatchObject({ operation_id: importing.job_id, kind: 'zip_import' });
    const blocked = await page.evaluate(async () => {
      const app = await globalThis.__dstuMobile!;
      return Promise.all(['cloud_config_ssot_clear', 'secure_delete_cloud_credentials'].map(async command => {
        try { await app.invoke(command); return ''; }
        catch (error) { return JSON.stringify(error); }
      }));
    });
    for (const error of blocked) expect(error).toContain('E_CLOUD_CONFIG_RESTORE_BUSY');
  } finally { await chooser.setFiles([]); }
  expect(await settledJob(page, importing.job_id)).toMatchObject({ status: 'cancelled', result: { success: false, error: null } });
  const backup = await job(page, 'data_governance_run_backup', { backupType: 'full', includeAssets: true });
  await page.evaluate(() => Object.defineProperty(window, 'showSaveFilePicker', {
    configurable: true, value: async () => { throw new DOMException('Cancelled', 'AbortError'); },
  }));
  const save = await invoke<BackupJobStartResponse>(page, 'data_governance_export_zip', { backupId: backup.stats.backup_id });
  expect(await settledJob(page, save.job_id)).toMatchObject({ status: 'cancelled', result: { success: false, error: null } });
  expect(await invoke(page, 'data_governance_get_backup_list')).toMatchObject([{ path: backup.stats.backup_id, restorable: true }]);
  expect(await invoke(page, 'cloud_config_ssot_clear')).toEqual({ configured: false });
});

test('two encrypted profiles exchange notes and files, keep retained images and propagate an orphan deletion', async ({ page, browser, baseURL }) => {
  const cloud = await mobileOrigin(baseURL!);
  const peer = await browser.newPage();
  const sync = async (device: Page, direction: 'upload' | 'download') => {
    const response = await invoke<{ success: boolean; error_message: string | null }>(device, 'data_governance_run_sync_with_progress', {
      direction, strategy: 'keep_latest', cloudConfig: cloud.config,
    });
    expect(response, response.error_message ?? direction).toMatchObject({ success: true, conflicts_detected: 0, skipped_changes: 0 });
  };
  try {
    await cloud.boot(page);
    await cloud.boot(peer);
    const note = await invoke<NoteItem>(page, 'notes_create', { note: { title: '复习', content_md: '双缝干涉' } });
    const save = () => invoke<{ relative_path: string }>(page, 'notes_save_asset', {
      noteId: note.id, base64Data: 'data:image/png;base64,' + png,
    });
    const linked = await save();
    const orphan = await save();
    const content = `双缝干涉 ![示意图](${linked.relative_path})`;
    await invoke(page, 'notes_update', { note: { id: note.id, content_md: content, expected_updated_at: note.updated_at } });
    const blocked = await page.evaluate(async relativePath => {
      try { await (await globalThis.__dstuMobile!).invoke('notes_delete_asset', { relativePath }); return ''; }
      catch (error) { return JSON.stringify(error); }
    }, linked.relative_path);
    expect(blocked).toContain('引用');
    await sync(page, 'upload');
    expect(await invoke(page, 'data_governance_get_pending_breakdown')).toMatchObject({ total_pending_changes: 0 });
    await sync(peer, 'download');
    expect(await invoke(peer, 'notes_get', { id: note.id })).toMatchObject({ content_md: content });
    const images = async () => {
      const assets = await invoke<{ relative_path: string }[]>(peer, 'notes_list_assets', { noteId: note.id });
      return assets.map(file => file.relative_path).sort();
    };
    expect(await images()).toEqual([linked.relative_path, orphan.relative_path].sort());
    expect(await invoke(page, 'notes_delete_asset', { relativePath: orphan.relative_path })).toBe(true);
    await sync(page, 'upload');
    // Hold a real OPFS writer open. The Worker must not acknowledge this
    // deletion until the lock has been released and the unlink has succeeded.
    const locked = await peer.evaluate(async ({ path, cloudConfig }) => {
      let folder = await navigator.storage.getDirectory();
      const parts = ['deep-student', 'slots', 'slotA', ...path.split('/')];
      for (const name of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(name);
      const file = await folder.getFileHandle(parts.at(-1)!);
      const writer = await file.createWritable({ keepExistingData: true });
      try {
        return await (await globalThis.__dstuMobile!).invoke('data_governance_run_sync_with_progress', {
          direction: 'download', strategy: 'keep_latest', cloudConfig,
        });
      } finally { await writer.abort(); }
    }, { path: orphan.relative_path, cloudConfig: cloud.config });
    expect(locked).toMatchObject({ success: false });
    expect(await images()).toContain(orphan.relative_path);
    await sync(peer, 'download');
    expect(await images()).toEqual([linked.relative_path]);
    await peer.evaluate(async () => (await globalThis.__dstuMobile!).shutdown());
    await peer.reload();
    await ready(peer);
    expect(await images()).toEqual([linked.relative_path]);
    const stored = await peer.evaluate(async path => {
      let folder = await navigator.storage.getDirectory();
      const parts = ['deep-student', 'slots', 'slotA', ...path.split('/')];
      for (const name of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(name);
      const file = await (await folder.getFileHandle(parts.at(-1)!)).getFile();
      return btoa(String.fromCharCode(...new Uint8Array(await file.arrayBuffer())));
    }, linked.relative_path);
    expect(stored).toBe(png);
  } finally {
    await peer.close();
    await cloud.close();
  }
});

/** Simulate local edits while the Worker is offline, then boot a fresh file index. */
async function restartWithFiles(page: Page, files: Record<string, string> = {}) {
  await page.evaluate(async entries => {
    await (await globalThis.__dstuMobile!).shutdown();
    for (const [path, content] of Object.entries(entries)) {
      let folder = await navigator.storage.getDirectory();
      const parts = ['deep-student', ...path.split('/')];
      for (const name of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(name, { create: true });
      const file = await folder.getFileHandle(parts.at(-1)!, { create: true });
      const writer = await file.createWritable();
      await writer.write(content);
      await writer.close();
    }
  }, files);
  await page.reload();
  await ready(page);
}

async function storedFile(page: Page, path: string) {
  return page.evaluate(async path => {
    const parts = ['deep-student', ...path.split('/')];
    let folder = await navigator.storage.getDirectory();
    try {
      for (const name of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(name);
      const file = await (await folder.getFileHandle(parts.at(-1)!)).getFile();
      return await file.text();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return null;
      throw error;
    }
  }, path);
}

test('a delayed mobile download cannot overwrite a newer offline edit after restarting the Worker', async ({ page, browser, baseURL }) => {
  const cloud = await mobileOrigin(baseURL!);
  const peer = await browser.newPage();
  const media = 'slots/slotA/anki_media/课程.wav';
  const skill = '.skills/demo/SKILL.md';
  const plugin = 'plugins/demo/material.txt';
  const ocr = 'pdf_ocr_sessions/lesson/pages.txt';
  const updates = (text: string) => ({ [media]: text, [skill]: text, [plugin]: text, [ocr]: text });
  const sync = async (device: Page, direction: 'upload' | 'download' | 'bidirectional') => {
    const result = await invoke(device, 'data_governance_run_sync_with_progress', {
      direction, strategy: 'keep_latest', cloudConfig: cloud.config,
    });
    expect(result).toMatchObject({ success: true, skipped_changes: 0 });
  };
  try {
    await Promise.all([cloud.boot(page), cloud.boot(peer)]);
    await restartWithFiles(page, {
      ...updates('OLD'),
      'plugins/demo/manifest.json': JSON.stringify({ platforms: ['mobile'] }),
      'plugins/native/manifest.json': JSON.stringify({ platforms: ['mobile'], native: true }),
      'plugins/native/lesson.txt': 'desktop only',
    });
    await sync(page, 'upload');
    await restartWithFiles(page, updates('NEW'));
    // The previous cloud content now gets a physical OPFS mtime later than NEW.
    await sync(peer, 'download');
    for (const path of Object.keys(updates('OLD'))) expect(await storedFile(peer, path)).toBe('OLD');
    expect(await storedFile(peer, 'plugins/native/lesson.txt')).toBeNull();
    await sync(page, 'upload');
    await restartWithFiles(peer);
    await sync(peer, 'bidirectional');
    for (const path of Object.keys(updates('NEW'))) expect(await storedFile(peer, path)).toBe('NEW');
    // Reverting to a previous value is still a real edit, including at the same byte length.
    await restartWithFiles(peer, { [media]: 'OLD' });
    await sync(peer, 'upload');
    await sync(page, 'download');
    expect(await storedFile(page, media)).toBe('OLD');
  } finally {
    await peer.close();
    await cloud.close();
  }
});

test('a mobile plugin download preserves incompatible folders and resumes only verified partial files', async ({ page, browser, baseURL }) => {
  const cloud = await mobileOrigin(baseURL!);
  const peer = await browser.newPage();
  const manifest = JSON.stringify({ platforms: ['mobile'] });
  const desktop = JSON.stringify({ platforms: ['desktop'], native: true });
  const source = Object.fromEntries(['desktop', 'unknown', 'hidden', 'retry'].flatMap(name => [
    [`plugins/${name}/manifest.json`, manifest],
    [`plugins/${name}/data/lesson.txt`, 'shared'],
  ]));
  const local = {
    'plugins/desktop/manifest.json': desktop,
    'plugins/desktop/data/lesson.txt': 'private',
    'plugins/unknown/data/lesson.txt': 'edited',
    'plugins/hidden/native.node': 'native',
    'plugins/retry/data/lesson.txt': 'shared',
  };
  const sync = (device: Page, direction: 'upload' | 'bidirectional') =>
    invoke(device, 'data_governance_run_sync_with_progress', { direction, strategy: 'keep_latest', cloudConfig: cloud.config });
  try {
    await Promise.all([cloud.boot(page), cloud.boot(peer)]);
    await restartWithFiles(peer, local);
    await restartWithFiles(page, { ...source, 'slots/slotA/anki_media/lesson.wav': 'voice' });
    expect(await sync(page, 'upload')).toMatchObject({ success: true });
    expect(await sync(peer, 'bidirectional')).toMatchObject({ success: false, error_message: expect.stringContaining('同名插件') });
    for (const [path, text] of Object.entries(local)) expect(await storedFile(peer, path)).toBe(text);
    expect(await storedFile(peer, 'plugins/hidden/manifest.json')).toBeNull();
    expect(await storedFile(peer, 'plugins/unknown/manifest.json')).toBeNull();
    expect(await storedFile(peer, 'plugins/retry/manifest.json')).toBe(manifest);
    expect(await storedFile(peer, 'slots/slotA/anki_media/lesson.wav')).toBe('voice');
  } finally {
    await peer.close();
    await cloud.close();
  }
});

const assignment = Buffer.from('课次,答案\r\n' + Array.from({ length: 3100 }, (_, i) => `${i},${i * 2}\r\n`).join('')).toString('base64');

async function uploadAssignment(device: Page, name: string, folderId?: string) {
  const result = await invoke<{ file: { id: string } }>(device, 'vfs_upload_file', {
    params: { folderId, name, mimeType: 'text/csv', base64Content: assignment },
  });
  return result.file.id;
}

async function expectAssignment(device: Page, fileId: string, content: string) {
  expect(await invoke(device, 'vfs_get_file_content', { fileId })).toMatchObject({ found: true, content });
}

function syncAssignment(
  device: Page, cloud: Awaited<ReturnType<typeof mobileOrigin>>, direction: 'upload' | 'download' | 'bidirectional',
) {
  return invoke<{ success: boolean; error_message: string | null }>(device, 'data_governance_run_sync_with_progress', {
    direction, strategy: 'keep_latest', cloudConfig: cloud.config,
  });
}

// Reproduce a pre-upgrade alias through the public transfer commands.
// 0.20.26 exported these VFS records without the CSV. Build that package
// from this device's real backup so the file and course IDs match its DAV rows.
async function legacyAssignment(source: Page) {
  const path = 'slots/slotA/sync_export.json';
  const previous = await storedFile(source, path);
  expect(await invoke(source, 'data_governance_export_sync_data').then(() => '', String))
    .toContain('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
  expect(await storedFile(source, path)).toBe(previous);
  const deviceId = await invoke<string>(source, 'cloud_sync_get_device_id');
  await source.evaluate(() => { Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true }); });
  const backup = await job(source, 'data_governance_run_backup', { backupType: 'full', includeAssets: true });
  const [download] = await Promise.all([
    source.waitForEvent('download'),
    job(source, 'data_governance_export_zip', { backupId: backup.stats.backup_id, excludeTrash: false }),
  ]);
  const zip = await JSZip.loadAsync(readFileSync(await download.path()));
  const csv = zip.file(/^assets\/vfs_blobs\/.+\.csv$/);
  expect(csv).toHaveLength(1);
  const originalPath = 'slots/slotA/' + csv[0]!.name.slice('assets/'.length);
  const contents = await csv[0]!.async('string');
  expect(Buffer.from(contents).toString('base64')).toBe(assignment);
  const bytes = await zip.file('vfs.db')!.async('nodebuffer');
  const baseDir = test.info().outputPath(crypto.randomUUID());
  const runner = fileURLToPath(new URL('./legacy-assignment.ts', import.meta.url));
  execFileSync(process.execPath, [runner, baseDir, deviceId], { input: bytes });
  return { output_path: '/deep-student/' + path, path, incoming: readFileSync(join(baseDir, 'legacy.json'), 'utf8'), originalPath, contents };
}

// Earlier readers could receive a file before its placement. A current
// complete import intentionally maintains two independent originals.
async function stagedAssignment(source: Page, cloud: Awaited<ReturnType<typeof mobileOrigin>>) {
  const { output_path: inputPath, path, incoming, originalPath, contents } = await legacyAssignment(source);
  const original = JSON.parse(incoming) as { pending_changes: Array<{ table_name: string }> };
  const beforePlacement = original.pending_changes.filter(row => row.table_name !== 'folder_items');
  expect(beforePlacement.length).toBeLessThan(original.pending_changes.length);
  return async (receiver: Page, complete = false) => {
    const payload = complete ? original : { ...original, pending_changes: beforePlacement };
    await restartWithFiles(receiver, { [path]: JSON.stringify(payload) });
    await invoke(receiver, 'cloud_sync_list_versions', { config: cloud.config });
    if (complete) {
      // The fresh reader has no local original yet. A failed import must
      // leave both the records and the retryable transfer untouched.
      const listing = await invoke(receiver, 'dstu_list', { path: '/' });
      const pending = await invoke(receiver, 'data_governance_get_pending_breakdown');
      expect(await invoke(receiver, 'data_governance_import_sync_data', { inputPath, strategy: 'use_cloud' })
        .then(() => '', String)).toContain('E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED');
      expect(await storedFile(receiver, path)).toBe(JSON.stringify(payload));
      expect(await invoke(receiver, 'vfs_list_files')).toEqual([]);
      expect(await invoke(receiver, 'dstu_list', { path: '/' })).toEqual(listing);
      expect(await invoke(receiver, 'data_governance_get_pending_breakdown')).toEqual(pending);
      await restartWithFiles(receiver, { [originalPath]: contents });
      await invoke(receiver, 'cloud_sync_list_versions', { config: cloud.config });
    }
    expect(await invoke(receiver, 'data_governance_import_sync_data', { inputPath, strategy: 'use_cloud' }))
      .toMatchObject({ success: true });
  };
}

test('the same attachment imported by two devices remains readable in both courses on a fresh device', async ({ page, browser, baseURL }) => {
  test.setTimeout(240_000);
  const cloud = await mobileOrigin(baseURL!);
  const peer = await browser.newPage();
  const fresh = await browser.newPage();
  const create = async (device: Page, course: string) => {
    const { id } = await invoke<{ id: string }>(device, 'dstu_folder_create', { title: course });
    return { folderId: id, fileId: await uploadAssignment(device, course + '.csv', id) };
  };
  const entries = (device: Page, folderId: string) =>
    invoke<{ id: string }[]>(device, 'dstu_list', { path: '/', options: { folderId } });
  try {
    await Promise.all([cloud.boot(page), cloud.boot(peer), cloud.boot(fresh)]);
    const [a, b] = await Promise.all([create(page, '物理'), create(peer, '微积分')]);
    expect(a.fileId).not.toBe(b.fileId);
    const [stageA, stageB] = await Promise.all([stagedAssignment(page, cloud), stagedAssignment(peer, cloud)]);
    expect(await syncAssignment(page, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(peer, cloud, 'upload')).toMatchObject({ success: true });
    await stageB(page);
    await stageA(peer);
    await stageA(fresh, true);
    await stageB(fresh);
    await restartWithFiles(fresh);
    expect(await syncAssignment(peer, cloud, 'bidirectional')).toMatchObject({ success: true });
    expect(await syncAssignment(fresh, cloud, 'download')).toMatchObject({ success: true });
    expect(await syncAssignment(page, cloud, 'download')).toMatchObject({ success: true });
    for (const device of [page, peer, fresh]) {
      const files = await invoke<{ id: string }[]>(device, 'vfs_list_files');
      expect(files).toHaveLength(1);
      for (const { folderId } of [a, b]) {
        const items = await entries(device, folderId);
        expect(items).toMatchObject([{ id: files[0]!.id }]);
        await expectAssignment(device, items[0]!.id, assignment);
      }
    }
    const mounts = await invoke<{ id: string }[]>(fresh, 'vfs_space_mount_list', { targetFolderId: b.folderId });
    expect(mounts).toHaveLength(1);
    expect(await invoke(fresh, 'vfs_space_mount_remove', { mountId: mounts[0]!.id })).toBe(true);
    expect(await syncAssignment(fresh, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(page, cloud, 'download')).toMatchObject({ success: true });
    expect(await entries(page, b.folderId)).toEqual([]);
    expect(await entries(page, a.folderId)).toMatchObject([{ id: a.fileId }]);
    await expectAssignment(page, a.fileId, assignment);
  } finally {
    await Promise.all([peer.close(), fresh.close()]);
    await cloud.close();
  }
});

test('a rejected record PUT keeps the last published attachment readable until the source retries', async ({ page, browser, baseURL }) => {
  test.setTimeout(240_000);
  let refuse = false;
  let intercepted = false;
  const cloud = await mobileOrigin(baseURL!, () => {
    if (refuse) intercepted = true;
    return refuse;
  });
  const peer = await browser.newPage();
  const fresh = await browser.newPage();
  try {
    await Promise.all([cloud.boot(page), cloud.boot(peer), cloud.boot(fresh)]);
    const fileId = await uploadAssignment(page, '微积分.csv');
    expect(await syncAssignment(page, cloud, 'upload')).toMatchObject({ success: true });
    const revised = Buffer.from('课次,答案\r\n21,42').toString('base64');
    await invoke(page, 'vfs_update_file_content', { params: { fileId, base64Content: revised } });
    expect(await invoke(page, 'data_governance_list_record_conflicts')).toEqual([]);
    refuse = true;
    expect(await syncAssignment(page, cloud, 'upload')).toMatchObject({ success: false });
    refuse = false;
    expect(intercepted).toBe(true);
    await expectAssignment(page, fileId, revised);
    expect((await invoke<{ total_pending_changes: number }>(page, 'data_governance_get_pending_breakdown')).total_pending_changes)
      .toBeGreaterThan(0);
    expect(await syncAssignment(peer, cloud, 'download')).toMatchObject({ success: true });
    await expectAssignment(peer, fileId, assignment);
    await restartWithFiles(page, {});
    expect(await syncAssignment(page, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(fresh, cloud, 'download')).toMatchObject({ success: true });
    await expectAssignment(fresh, fileId, revised);
  } finally {
    await Promise.all([peer.close(), fresh.close()]);
    await cloud.close();
  }
});

test('two courses with the same attachment retain independent bookmarks, pages and favorites', async ({ page, browser, baseURL }) => {
  test.setTimeout(240_000);
  const cloud = await mobileOrigin(baseURL!);
  const peer = await browser.newPage();
  const fresh = await browser.newPage();
  const create = async (device: Page, course: string, lastPage: number, isFavorite: boolean) => {
    const { id: folderId } = await invoke<{ id: string }>(device, 'dstu_folder_create', { title: course });
    const fileName = course + '.csv';
    const id = await uploadAssignment(device, fileName, folderId);
    const bookmarks = [{ id: course + '-revision', page: lastPage, title: '复习' + course }];
    await invoke(device, 'dstu_set_metadata', { path: id, metadata: { readingProgress: { page: lastPage } } });
    await invoke(device, 'dstu_set_metadata', { path: id, metadata: { bookmarks } });
    await invoke(device, 'dstu_set_favorite', { path: id, favorite: isFavorite });
    return { folderId, file: { id, fileName, lastPage, isFavorite, bookmarks } };
  };
  const check = async (device: Page, course: Awaited<ReturnType<typeof create>>) => {
    const { folderId, file } = course;
    expect(await invoke(device, 'dstu_list', { path: '/', options: { folderId } })).toMatchObject([{ id: file.id }]);
    expect(await invoke(device, 'vfs_get_file', { fileId: file.id })).toMatchObject(file);
    await expectAssignment(device, file.id, assignment);
  };
  try {
    await Promise.all([cloud.boot(page), cloud.boot(peer), cloud.boot(fresh)]);
    const first = await create(page, '物理', 2, true);
    expect(await syncAssignment(page, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(fresh, cloud, 'download')).toMatchObject({ success: true });
    const second = await create(peer, '微积分', 4, false);
    expect(await syncAssignment(peer, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(fresh, cloud, 'download')).toMatchObject({ success: true });
    await restartWithFiles(fresh);
    await check(fresh, first);
    await check(fresh, second);
    second.file.bookmarks.push({ id: 'added-after-download', page: 3, title: '补充例题' });
    await invoke(fresh, 'dstu_set_metadata', { path: second.file.id, metadata: { bookmarks: second.file.bookmarks } });
    expect(await syncAssignment(fresh, cloud, 'bidirectional')).toMatchObject({ success: true });
    for (const device of [page, peer]) {
      expect(await syncAssignment(device, cloud, 'download')).toMatchObject({ success: true });
      await check(device, first);
      await check(device, second);
      expect(await invoke(device, 'vfs_list_files')).toHaveLength(2);
    }
  } finally {
    await Promise.all([peer.close(), fresh.close()]);
    await cloud.close();
  }
});

test('purging an independent import keeps the other course readable across a restart and a first download', async ({ page, browser, baseURL }) => {
  test.setTimeout(240_000);
  const cloud = await mobileOrigin(baseURL!);
  const [peer, cached, fresh] = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()]);
  const importFile = async (device: Page, title: string) => {
    const { id: folderId } = await invoke<{ id: string }>(device, 'dstu_folder_create', { title });
    return { folderId, id: await uploadAssignment(device, '练习.csv', folderId) };
  };
  try {
    await Promise.all([page, peer, cached].map(device => cloud.boot(device)));
    const first = await importFile(page, '微积分');
    expect(await syncAssignment(page, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(cached, cloud, 'download')).toMatchObject({ success: true });
    const second = await importFile(peer, '物理');
    expect(first.id).not.toBe(second.id);
    await (await stagedAssignment(peer, cloud))(cached);
    expect(await syncAssignment(peer, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(cached, cloud, 'download')).toMatchObject({ success: true });
    await restartWithFiles(cached);
    expect(await invoke(cached, 'vfs_list_files')).toMatchObject([{ id: first.id }]);
    const removed = { id: first.id, itemType: 'file' };
    await invoke(page, 'dstu_soft_delete', removed);
    await invoke(page, 'dstu_permanently_delete', removed);
    expect(await syncAssignment(page, cloud, 'bidirectional')).toMatchObject({ success: true });
    await cloud.boot(fresh);
    for (const reader of [cached, fresh]) {
      expect(await syncAssignment(reader, cloud, 'download')).toMatchObject({ success: true });
      await restartWithFiles(reader);
      expect(await invoke(reader, 'vfs_list_files')).toMatchObject([{ id: second.id }]);
      expect(await invoke(reader, 'dstu_list_trash')).toEqual([]);
      expect(await invoke(reader, 'dstu_list', { path: '/', options: { folderId: first.folderId } })).toEqual([]);
      expect(await invoke(reader, 'dstu_list', { path: '/', options: { folderId: second.folderId } }))
        .toMatchObject([{ id: second.id }]);
      await expectAssignment(reader, second.id, assignment);
      expect(await invoke(reader, 'data_governance_get_pending_breakdown')).toMatchObject({ total_pending_changes: 0 });
    }
  } finally {
    await Promise.all([peer.close(), cached.close(), fresh.close()]);
    await cloud.close();
  }
});

test('an offline bookmark survives an independent purge as a copy without changing the other course', async ({ page, browser, baseURL }) => {
  test.setTimeout(300_000);
  const cloud = await mobileOrigin(baseURL!);
  const [peer, cached, fresh] = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()]);
  const original = [{ id: 'original', title: '讲义', page: 2 }];
  const edited = [{ id: 'offline', title: '离线复习', page: 3 }];
  const importFile = async (device: Page, title: string) => {
    const { id: folderId } = await invoke<{ id: string }>(device, 'dstu_folder_create', { title });
    const id = await uploadAssignment(device, '讲义.csv', folderId);
    await invoke(device, 'dstu_set_metadata', { path: id, metadata: { readingProgress: { page: 2 } } });
    await invoke(device, 'dstu_set_metadata', { path: id, metadata: { bookmarks: original } });
    return { id, folderId };
  };
  const conflicts = () => invoke<Array<{ id: number; record_id: string; side: string; data_json: string }>>(
    cached, 'data_governance_list_record_conflicts');
  try {
    await Promise.all([page, peer, cached].map(device => cloud.boot(device)));
    const first = await importFile(page, '微积分');
    expect(await syncAssignment(page, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(cached, cloud, 'download')).toMatchObject({ success: true });
    const second = await importFile(peer, '物理');
    await (await stagedAssignment(peer, cloud))(cached);
    expect(await syncAssignment(peer, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(cached, cloud, 'download')).toMatchObject({ success: true });
    await restartWithFiles(cached);
    expect(await invoke(cached, 'vfs_list_files')).toMatchObject([{ id: first.id }]);
    await invoke(cached, 'dstu_set_metadata', { path: first.id, metadata: { readingProgress: { page: 3 } } });
    await invoke(cached, 'dstu_set_metadata', { path: first.id, metadata: { bookmarks: edited } });
    await invoke(page, 'dstu_soft_delete', { id: first.id, itemType: 'file' });
    await invoke(page, 'dstu_permanently_delete', { id: first.id, itemType: 'file' });
    expect(await syncAssignment(page, cloud, 'bidirectional')).toMatchObject({ success: true });
    expect(await syncAssignment(cached, cloud, 'bidirectional')).toMatchObject({ conflicts_detected: 2 });
    await restartWithFiles(cached);
    const initial = await conflicts();
    expect(initial).toHaveLength(2);
    expect(initial.find(row => row.side === 'cloud')).toMatchObject({ record_id: first.id, data_json: 'null' });
    expect(JSON.parse(initial.find(row => row.side === 'local')!.data_json))
      .toMatchObject({ last_page: 3, __sync_file_purge: { removed_id: first.id } });
    await invoke(cached, 'data_governance_discard_all_quarantine');
    expect(await syncAssignment(cached, cloud, 'bidirectional')).toMatchObject({ changes_uploaded: 0 });
    expect(await invoke(cached, 'data_governance_get_pending_breakdown')).toMatchObject({ total_pending_changes: 2 });

    // An offline transfer must neither publish these bookmarks under the other
    // course's file ID nor replace the file being considered by the user.
    await invoke(peer, 'dstu_set_metadata', { path: second.id, metadata: { readingProgress: { page: 7 } } });
    const exported = await legacyAssignment(peer);
    const { path, incoming } = exported;
    expect(JSON.parse(incoming).pending_changes).toContainEqual(expect.objectContaining({
      record_id: second.id, data: expect.objectContaining({ last_page: 7 }),
    }));
    await restartWithFiles(cached, { [path]: incoming });
    await invoke(cached, 'cloud_sync_list_versions', { config: cloud.config });
    const needsChoice = 'E_SYNC_FILE_PURGE_DECISION_REQUIRED';
    expect(await invoke(cached, 'data_governance_export_sync_data').then(() => '', String)).toContain(needsChoice);
    const retryImport = () => invoke(cached, 'data_governance_import_sync_data', {
      inputPath: exported.output_path, strategy: 'use_cloud',
    });
    expect(await retryImport().then(() => '', String)).toContain(needsChoice);
    await restartWithFiles(cached);
    expect(await storedFile(cached, path)).toBe(incoming);
    expect(await conflicts()).toEqual(initial);
    expect(await invoke(cached, 'vfs_get_file', { fileId: first.id })).toMatchObject({ lastPage: 3, bookmarks: edited });

    await invoke(cached, 'dstu_set_metadata', { path: first.id, metadata: { readingProgress: { page: 4 } } });
    const decide = (ids: number[]) => invoke(cached, 'data_governance_resolve_record_conflict', {
      databaseName: 'vfs', tableName: 'files', recordId: first.id, resolution: 'keep_local',
      mergedDataJson: null, expectedConflictIds: ids,
    });
    expect(await decide(initial.map(row => row.id)).then(() => '', reason => String(reason))).toContain('旧决策未执行');
    await restartWithFiles(cached);
    const updated = await conflicts();
    expect(JSON.parse(updated.find(row => row.side === 'local')!.data_json)).toMatchObject({ last_page: 4 });
    await decide(updated.map(row => row.id));
    expect(await syncAssignment(cached, cloud, 'bidirectional')).toMatchObject({ success: true, changes_uploaded: 3 });
    expect(await conflicts()).toEqual([]);
    await cloud.boot(fresh);
    expect(await syncAssignment(fresh, cloud, 'download')).toMatchObject({ success: true });
    for (const reader of [cached, fresh]) {
      await restartWithFiles(reader);
      const items = await invoke<Array<{ id: string }>>(reader, 'dstu_list', { path: '/', options: { folderId: first.folderId } });
      expect(items).toHaveLength(1);
      const copy = items[0]!.id;
      expect([first.id, second.id]).not.toContain(copy);
      expect(await invoke(reader, 'vfs_get_file', { fileId: copy })).toMatchObject({
        fileName: expect.stringMatching(/^讲义 \(.+\)\.csv$/u), lastPage: 4, bookmarks: edited,
      });
      await expectAssignment(reader, copy, assignment);
      expect(await invoke(reader, 'dstu_list', { path: '/', options: { folderId: second.folderId } }))
        .toMatchObject([{ id: second.id }]);
      expect(await invoke(reader, 'vfs_get_file', { fileId: second.id })).toMatchObject({
        fileName: '讲义.csv', lastPage: 2, bookmarks: original,
      });
      await expectAssignment(reader, second.id, assignment);
      expect(await invoke(reader, 'data_governance_get_pending_breakdown')).toMatchObject({ total_pending_changes: 0 });
    }
    expect(await retryImport()).toMatchObject({ success: true, imported_changes: 1, conflicts_detected: 0 });
    expect(await invoke(cached, 'vfs_get_file', { fileId: second.id })).toMatchObject({ lastPage: 7, bookmarks: original });
    const [copy] = await invoke<Array<{ id: string }>>(cached, 'dstu_list', { path: '/', options: { folderId: first.folderId } });
    expect(await invoke(cached, 'vfs_get_file', { fileId: copy!.id })).toMatchObject({ lastPage: 4, bookmarks: edited });
  } finally {
    await Promise.all([peer.close(), cached.close(), fresh.close()]);
    await cloud.close();
  }
});

test('identical first readings keep both original course files through a later edit and purge', async ({ page, browser, baseURL }) => {
  test.setTimeout(300_000);
  const cloud = await mobileOrigin(baseURL!);
  const [peer, fresh, afterPurge] = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()]);
  const create = async (device: Page, title: string) => {
    const { id: folderId } = await invoke<{ id: string }>(device, 'dstu_folder_create', { title });
    const id = await uploadAssignment(device, '讲义.csv', folderId);
    await invoke(device, 'dstu_set_metadata', { path: id, metadata: { readingProgress: { page: 2 } } });
    return { id, folderId };
  };
  const check = async (device: Page, course: { id: string; folderId: string }, lastPage: number) => {
    expect(await invoke(device, 'dstu_list', { path: '/', options: { folderId: course.folderId } }))
      .toMatchObject([{ id: course.id }]);
    const file = await invoke<{ blobHash: string }>(device, 'vfs_get_file', { fileId: course.id });
    expect(file).toMatchObject({ fileName: '讲义.csv', lastPage, blobHash: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    await expectAssignment(device, course.id, assignment);
    return file.blobHash;
  };
  try {
    await Promise.all([page, peer, fresh].map(device => cloud.boot(device)));
    const [first, second] = await Promise.all([create(page, '物理'), create(peer, '微积分')]);
    expect(first.id).not.toBe(second.id);
    expect(await syncAssignment(page, cloud, 'upload')).toMatchObject({ success: true });
    expect(await syncAssignment(peer, cloud, 'bidirectional')).toMatchObject({ success: true });
    for (const device of [page, fresh]) expect(await syncAssignment(device, cloud, 'download')).toMatchObject({ success: true });
    for (const device of [page, peer, fresh]) {
      await restartWithFiles(device);
      expect(await invoke(device, 'vfs_list_files')).toHaveLength(2);
      expect(await check(device, first, 2)).toBe(await check(device, second, 2));
      expect(await invoke(device, 'data_governance_list_record_conflicts')).toEqual([]);
    }

    await invoke(peer, 'dstu_set_metadata', { path: second.id, metadata: { readingProgress: { page: 6 } } });
    expect(await syncAssignment(peer, cloud, 'upload')).toMatchObject({ success: true });
    for (const device of [page, fresh]) {
      expect(await syncAssignment(device, cloud, 'download')).toMatchObject({ success: true });
      await restartWithFiles(device);
      expect(await check(device, first, 2)).toBe(await check(device, second, 6));
      expect(await invoke(device, 'data_governance_list_record_conflicts')).toEqual([]);
      expect(await syncAssignment(device, cloud, 'bidirectional')).toMatchObject({ success: true, changes_uploaded: 0 });
    }

    await invoke(page, 'dstu_soft_delete', { id: first.id, itemType: 'file' });
    await invoke(page, 'dstu_permanently_delete', { id: first.id, itemType: 'file' });
    expect(await syncAssignment(page, cloud, 'bidirectional')).toMatchObject({ success: true });
    await cloud.boot(afterPurge);
    for (const device of [peer, fresh, afterPurge]) {
      expect(await syncAssignment(device, cloud, 'download')).toMatchObject({ success: true });
      await restartWithFiles(device);
      expect(await invoke(device, 'vfs_list_files')).toMatchObject([{ id: second.id }]);
      expect(await invoke(device, 'dstu_list', { path: '/', options: { folderId: first.folderId } })).toEqual([]);
      await check(device, second, 6);
      expect(await invoke(device, 'data_governance_list_record_conflicts')).toEqual([]);
      expect(await invoke(device, 'data_governance_get_pending_breakdown')).toMatchObject({ total_pending_changes: 0 });
    }
  } finally {
    await Promise.all([peer.close(), fresh.close(), afterPurge.close()]);
    await cloud.close();
  }
});

test('a reset frees the request ID for a new answer without losing prior mastery events', async ({ page, browser, baseURL }) => {
  test.setTimeout(240_000);
  const cloud = await mobileOrigin(baseURL!);
  const [peer, offline, fresh] = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()]);
  const sync = async (device: Page, direction: 'download' | 'bidirectional') => {
    expect(await syncAssignment(device, cloud, direction)).toMatchObject({ success: true, conflicts_detected: 0 });
  };
  try {
    await Promise.all([page, peer, offline].map(device => cloud.boot(device)));
    const exam = await invoke<{ id: string; sourceId?: string }>(page, 'dstu_create', {
      path: '/', options: { type: 'exam', name: '重新练习' },
    });
    const { id: questionId } = await invoke<{ id: string }>(page, 'qbank_create_question', { params: {
      exam_id: exam.sourceId ?? exam.id, card_id: null, question_label: null, content: '1+1=?', answer: 'A',
      options: [{ key: 'A', content: '2' }, { key: 'B', content: '3' }], explanation: '基础加法',
      question_type: 'single_choice', difficulty: 'easy', tags: ['算术'], source_type: 'manual',
      source_ref: null, images: null, parent_id: null,
    } });
    const answer = () => invoke<{ submission_id: string }>(page, 'qbank_submit_answer', { request: {
      question_id: questionId, user_answer: 'B', client_request_id: 'attempt-1', is_correct_override: false,
    } });
    const first = await answer();
    await sync(page, 'bidirectional');
    for (const device of [peer, offline]) await sync(device, 'download');
    const retake = async () => {
      await invoke(peer, 'qbank_reset_questions_progress', { questionIds: [questionId] });
      await sync(peer, 'bidirectional');
      await sync(page, 'download');
      expect(await invoke(page, 'qbank_get_submissions', { questionId })).toEqual([]);
      const next = await answer();
      await sync(page, 'bidirectional');
      await sync(peer, 'download');
      return next;
    };
    const second = await retake();
    const third = await retake();
    expect(new Set([first, second, third].map(row => row.submission_id)).size).toBe(3);
    await cloud.boot(fresh);
    for (const device of [offline, fresh]) await sync(device, 'download');
    for (const device of [page, peer, offline, fresh]) {
      await restartWithFiles(device);
      expect(await invoke(device, 'qbank_get_question', { questionId }))
        .toMatchObject({ attempt_count: 1, correct_count: 0, user_answer: 'B' });
      expect(await invoke(device, 'qbank_get_submissions', { questionId }))
        .toMatchObject([{ id: third.submission_id, user_answer: 'B', is_correct: false }]);
      expect(await invoke(device, 'mastery_get_overview', { limit: 5 }))
        .toMatchObject({ weakest: [{ conceptKey: '算术', total: 3, wrongCount: 3 }] });
      expect(await invoke(device, 'data_governance_list_record_conflicts')).toEqual([]);
      expect(await invoke(device, 'data_governance_get_pending_breakdown')).toMatchObject({ total_pending_changes: 0 });
    }
  } finally {
    await Promise.all([peer.close(), offline.close(), fresh.close()]);
    await cloud.close();
  }
});
