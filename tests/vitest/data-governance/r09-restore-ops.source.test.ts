import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * [R09-restore-ops] RESTORE-MATRIX-R07 运维缺口收口的锁定测试。
 *
 * 锁定三件事（都是"删掉也不会有编译错误、但会静默退化"的契约）：
 * - P2-1：用户指南 16 必须写明旧 .encryption-marker 被错密码设备
 *   抢先升级后的无损核查步骤，保留标记与云端备份；
 * - P2-2：云端 ZIP 下载断点续传——trait 默认实现 fail-closed、WebDAV
 *   声明支持、编排层保留断点并做整文件 SHA256 兜底；
 * - P3：加密全保真 ZIP 无密码导入必须在解压任何条目之前早失败
 *   （续传与非续传共用同一预检）。
 */

const read = (relativePath: string): string =>
  readFileSync(resolve(process.cwd(), relativePath), 'utf8');

describe('P2-1: user guide 16 documents the wrong-password marker takeover unlock', () => {
  const guide = read('docs/user-guide/16-数据管理与云同步.md');

  it('explains the takeover scenario for legacy markers without a verifier', () => {
    expect(guide).toContain('.encryption-marker');
    expect(guide).toContain('抢先');
    expect(guide).toContain('加密密码与该云端目录既有加密备份使用的密码不一致');
    expect(guide).not.toMatch(/下载与恢复不受标记影响|下载恢复不受影响/);
  });

  it('checks a known encrypted backup without replacing local data or modifying the cloud marker', () => {
    const instructions = guide.split('## 云端加密密码不一致时怎么办')[1]?.split('<details>')[0];
    expect(instructions).toContain('暂停各端自动同步和上传');
    expect(instructions).toContain('保留原目录、标记、`backups/` 和 `manifests/`');
    expect(instructions).toContain('「仅导入」');
    expect(instructions).toContain('不要用整机恢复来试密码');
    expect(instructions).toContain('纠正配错密码的设备');
    expect(instructions).toContain('新的空目录');
    expect(guide).not.toMatch(/删除云端标记|删除根目录下的 `\.encryption-marker`|仅删除 `\.encryption-marker`/);

    const english = read('docs/user-guide/en/06-sync-backup-mobile-webui.md');
    expect(english).toContain('Preserve the entire original folder');
    expect(english).toContain('Use **Import only** on a known encrypted version');
    expect(english).not.toContain('Delete only `.encryption-marker`');
    for (const locale of ['zh-CN', 'en-US']) {
      const copy = JSON.parse(read(`src/locales/${locale}/cloudStorage.json`));
      expect(copy.errors.e2eeMarkerCorrupted).not.toMatch(/删除或重写|delete or rewrite/i);
      expect(JSON.stringify(copy)).not.toMatch(/孤儿对象不影响任何恢复|Orphaned objects never affect any restore/i);
    }
  });

  it('has an FAQ entry routing the exact error message to the unlock section', () => {
    expect(guide).toContain(
      '上传时提示「加密密码与该云端目录既有加密备份使用的密码不一致」',
    );
  });
});

describe('P2-2: resumable cloud ZIP download stays honest', () => {
  const traits = read('host/plugins/sync-providers/src/traits.ts');
  const webdav = read('host/plugins/sync-providers/src/webdav.ts');
  const s3 = read('host/plugins/sync-providers/src/s3.ts');
  const syncManager = read('host/plugins/sync-providers/src/sync_manager.ts');
  const repoCheck = read('host/plugins/sync-providers/src/repo_check.ts');
  const resume = read('host/plugins/sync-providers/src/resume.ts');
  const syncMod = read('host/plugins/sync/src/file-transfer.ts');
  const guide = read('docs/user-guide/16-数据管理与云同步.md');

  it('keeps the fail-closed default for providers without resume support', () => {
    expect(traits).toContain('RESUMABLE_DOWNLOAD_UNSUPPORTED');
    expect(traits).toContain('该云存储后端不支持断点续传下载（fail-closed）');
    expect(traits).toContain('supportsResumableDownload(): boolean { return false; }');
  });

  it('WebDAV advertises resume support and refuses misaligned Content-Range', () => {
    expect(webdav).toContain('override supportsResumableDownload(): boolean { return true; }');
    expect(webdav).toContain('续传起点与请求不一致');
    // 服务端忽略 Range（HTTP 200）必须诚实从零重下，不冒充续传。
    expect(webdav).toMatch(/res\.status === 200\) \{[\s\S]{0,120}?actualStart = 0;/);
    // 字节数不足即失败，禁止静默截断当成功。
    expect(webdav).toContain('written !== totalSize');
    expect(webdav).toContain("ensureMemoryGetMatchesDeclaredLen('WebDAV'");
    expect(webdav).toContain('WebDAV 内存对象下载停滞超过 90 秒');
  });

  it('desktop S3 advertises Range resume and refuses misaligned Content-Range', () => {
    expect(s3).toContain('override supportsResumableDownload(): boolean { return true; }');
    expect(s3).toContain('Range: `bytes=${resumeFrom}-`');
    expect(s3).toContain('续传起点与请求不一致');
    expect(s3).toContain('written !== totalSize');
    expect(s3).toContain('private async uploadPart(');
    expect(s3).toContain('new UploadPartCommand(');
    expect(s3).toContain("ensureMemoryGetMatchesDeclaredLen('S3'");
    expect(s3).toContain('S3 内存对象下载停滞超过 90 秒');
    expect(s3).toContain('abortStaleMultipartUploads');
    expect(s3).toContain('MULTIPART_STALE_SECS');
  });

  it('orchestration keeps the .part checkpoint and verifies the whole-file SHA256', () => {
    expect(syncManager).toContain('supportsResumableDownload()');
    // Internal imports can reuse a version ID across accounts. Bind their
    // checkpoint to its content, preserving the original manual download ID.
    expect(syncManager).toContain('importDestination ? `${version.id}.${version.checksum.toLowerCase()}` : version.id');
    expect(syncManager).toContain('.${partialId}.zip.part');
    expect(syncManager).toContain('prepareDownloadPartial?.(partialPath)');
    expect(syncManager).toContain('hashFileSha256');
    expect(syncManager).toContain('SHA256 校验失败');
  });

  it('repo check uses resumable download when the provider advertises it', () => {
    expect(repoCheck).toContain('downloadObjectForCheck');
    expect(repoCheck).toContain('getFileWithOptionalResume');
    // 每个对象必须先清残留，续传路径会追加，复用同一 .partial 会串对象。
    expect(repoCheck).toContain('fs.rm(localPath, { force: true })');
    expect(resume).toContain('getFileResumable');
    expect(resume).toContain('RESUMABLE_GET_ATTEMPTS');
    expect(resume).toContain('destResumeLen');
    expect(guide).toContain('巡检同一对象时支持**断点续传**');
    expect(guide).toContain('FTP 仍整包重下');
  });

  it('file-level objects resume beside dest, never appending onto the live file', () => {
    expect(syncMod).toContain('contentKeyedPartPath');
    expect(syncMod).toContain('cleanupStaleParts');
    expect(syncMod).toContain('getFileWithOptionalResume');
    expect(syncMod).not.toContain('dsbk-dl-');
    expect(resume).toContain('export function contentKeyedPartPath');
    expect(resume).toContain('.ds-dl.part');
    expect(guide).toContain('工作区 / 数据块 / 资产');
    expect(guide).toContain('按内容哈希区分');
  });
});

describe('P3: encrypted ZIP import without password fails before extraction', () => {
  const zipExport = [
    'host/plugins/backup/src/zip.ts',
    'host/plugins/backup/src/zip/shared.ts',
    'host/plugins/backup/src/zip/ArchiveReader.ts',
    'host/plugins/backup/src/zip/ArchiveWriter.ts',
    'host/plugins/backup/src/zip/EncryptionStream.ts',
  ].map(read).join('\n');

  it('routes imports through one shared password precheck', () => {
    expect(zipExport).toContain('async function precheckSealedPayloadPassword');
    expect(zipExport).toContain('await precheckSealedPayloadPassword(');
  });

  it('keeps the caller-visible error messages stable for both paths', () => {
    expect(zipExport).toContain(
      '这是加密全保真备份 ZIP：请提供导出时设置的备份密码后重试导入',
    );
    expect(zipExport).toContain(
      '这是加密全保真备份 ZIP：断点续传必须携带导出时设置的备份密码。请提供备份密码后重新恢复导入任务',
    );
  });
});
