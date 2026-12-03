import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkModulesClosure } from '../../../../scripts/portability/lib/portability.mjs';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { ExecutionContext, ToolResultInfo } from '../../chat/api.ts';
import {
  extractUrlFromShortcutBytes,
  isBilibiliLectureShortcutUrl,
  type VfsDatabase,
} from '../../vfs/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
// boundary-allow cross-plugin-impl: 测试用真实仓储验证 Agent B 站链接工具落位与跨空间零拷贝挂载
import { AttachmentRepo } from '../../vfs-repos/repository/attachments.ts';
// boundary-allow cross-plugin-impl: 同上；文件读写经由 files 仓储
import { FileRepo } from '../../vfs-repos/repository/files.ts';
// boundary-allow cross-plugin-impl: 同上；验证 Study Space 文件夹落位与跨空间挂载
import { FolderRepo, newFolder } from '../../vfs-repos/repository/folders.ts';
// boundary-allow cross-plugin-impl: 同上；验证导入字幕与无字幕可播放条目
import { MediaTranscriptRepo } from '../../vfs-repos/repository/media-transcripts.ts';
// boundary-allow cross-plugin-impl: 同上；验证跨空间零拷贝挂载记录
import { StudySpaceRepo } from '../../vfs-repos/repository/study-spaces.ts';
import type { BiliLookup, BiliLookupClient } from '../src/bilibili-client.ts';
import { parseLink } from '../src/bilibili-links.ts';
import { MediaError } from '../src/errors.ts';
import { BilibiliToolExecutor, type BilibiliToolExecutorDeps } from '../src/tools/bilibili-tool-executor.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

let templateDir: string;
let rootDir: string;
let storage: ReturnType<typeof createStorageService>;
let conn: DatabaseHandle;
let database: VfsDatabase;
let repos: VfsReposService;

const BCC_SUBTITLE = JSON.stringify({
  type: 'AIsubtitle',
  body: [
    { from: 12.0, to: 18.5, content: '快重传收到三个重复确认后立即重传报文段' },
    { from: 18.5, to: 26.0, content: '快恢复把慢开始门限与拥塞窗口减半而非置为 1' },
  ],
});

beforeAll(async () => {
  templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-tool-schema-'));
  const source = createStorageService({ baseDir: templateDir, dataLocalDir: templateDir });
  try {
    const report = await source.migrations.runAll();
    expect(report.success, report.error ?? '').toBe(true);
  } finally {
    source.dispose();
  }
}, 120_000);

afterAll(() => {
  fs.rmSync(templateDir, { recursive: true, force: true });
}, 120_000);

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-tool-run-'));
  fs.cpSync(templateDir, rootDir, { recursive: true });
  storage = createStorageService({ baseDir: rootDir, dataLocalDir: rootDir });
  conn = storage.database('vfs');
  database = {
    getConnSafe: () => conn,
    getConn: () => conn,
    blobsDir: () => path.join(rootDir, 'vfs_blobs'),
    appDataDir: () => rootDir,
  } as unknown as VfsDatabase;
  repos = {
    files: new FileRepo(),
    attachments: new AttachmentRepo(),
    mediaTranscripts: new MediaTranscriptRepo(),
    folders: new FolderRepo(),
    studySpaces: new StudySpaceRepo(),
  } as unknown as VfsReposService;
}, 60_000);

afterEach(() => {
  storage?.dispose();
  fs.rmSync(rootDir, { recursive: true, force: true });
}, 60_000);

function makeExecContext(overrides: Partial<ExecutionContext> = {}): {
  ctx: ExecutionContext;
  saved: ToolResultInfo[];
} {
  const saved: ToolResultInfo[] = [];
  const ctx = {
    session_id: 'sess_bili_test',
    message_id: 'msg_1',
    block_id: 'blk_1',
    variant_id: null,
    skill_state_version: 1,
    round_id: 'rnd_1',
    tauri_window: { window: 'main', webview: 'main' },
    emitToolCallStart: vi.fn(),
    emitter: {
      emitEndWithMeta: vi.fn(),
      emitErrorWithMeta: vi.fn(),
    },
    saveToolBlock: (info: ToolResultInfo) => {
      saved.push(info);
    },
    isCancelled: () => false,
    ...overrides,
  } as unknown as ExecutionContext;
  return { ctx, saved };
}

function makeFakeLookup(options: {
  bvid: string;
  page: number;
  subtitleState: BiliLookup['subtitleState'];
  hasSubtitleTrack: boolean;
}): BiliLookup {
  return {
    video: {
      bvid: options.bvid,
      aid: 70228743,
      title: '王道计算机考研 计算机网络',
      owner: '王道计算机教育',
      cover: 'https://i0.hdslb.com/bfs/archive/cover.jpg',
      durationMs: 42_000_000,
      pages: [
        { page: 1, cid: 1001, part: '1.1 计算机网络概述', durationMs: 900_000 },
        { page: options.page, cid: 30525752598, part: '5.3.6_2 TCP拥塞控制(快重传和快恢复)', durationMs: 390_000 },
      ],
    },
    page: {
      page: options.page,
      cid: 30525752598,
      part: '5.3.6_2 TCP拥塞控制(快重传和快恢复)',
      durationMs: 390_000,
    },
    tracks: options.hasSubtitleTrack
      ? [{ lan: 'ai-zh', lanDoc: '中文（自动生成）', ai: true, url: 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/test.json' }]
      : [],
    subtitleState: options.subtitleState,
    subtitleError:
      options.subtitleState === 'login_required'
        ? { code: 'bilibili-login-required', message: 'B 站接口要求登录账号后才能拉取字幕' }
        : null,
  };
}

describe('BilibiliToolExecutor & shortcut helpers', () => {
  it('keeps zero Node runtime dependencies in bilibili-tool-executor closure', () => {
    expect(
      checkModulesClosure(REPO_ROOT, ['host/plugins/media/src/tools/bilibili-tool-executor.ts']),
    ).toEqual([]);
  });

  it('probes multi-P Bilibili share text and imports playable link items with subtitles into active Study Space folder', async () => {
    const spaceFolder = newFolder('408 计算机网络');
    repos.folders.createFolder(conn, spaceFolder);

    const onItemSaved = vi.fn();
    const emitCreated = vi.fn();
    const deps: BilibiliToolExecutorDeps = {
      database: () => database,
      repos: () => repos,
      withLookup: async (run) =>
        run(async (input, explicitPage) => {
          const parsed = parseLink(input);
          expect(parsed.kind).toBe('video');
          const resolvedPage =
            explicitPage ?? (parsed.kind === 'video' ? (parsed.target.page ?? 1) : 1);
          const lookup = makeFakeLookup({
            bvid: 'BV19E411D78Q',
            page: resolvedPage,
            subtitleState: 'available',
            hasSubtitleTrack: true,
          });
          const client = {
            subtitleBytes: vi.fn(async () => [
              { lan: 'ai-zh', lanDoc: '中文（自动生成）', ai: true },
              new TextEncoder().encode(BCC_SUBTITLE),
            ]),
          } as unknown as BiliLookupClient;
          return { lookup, client, route: 'native' };
        }),
      onItemSaved,
      emitCreated,
      log: { info: vi.fn(), warn: vi.fn() },
    };

    const executor = new BilibiliToolExecutor(deps);
    expect(executor.canHandle('builtin-media_bilibili_probe')).toBe(true);
    expect(executor.canHandle('builtin-media_bilibili_add')).toBe(true);
    expect(executor.sensitivityLevel('builtin-media_bilibili_probe')).toBe('low');
    expect(executor.sensitivityLevel('builtin-media_bilibili_add')).toBe('medium');

    const { ctx: probeCtx } = makeExecContext();
    const probeRes = await executor.execute(
      {
        id: 'call_probe',
        name: 'builtin-media_bilibili_probe',
        arguments: {
          input: '【王道计算机考研 计算机网络】 https://www.bilibili.com/video/BV19E411D78Q?p=86',
        },
      },
      probeCtx,
    );
    expect(probeRes.success).toBe(true);
    expect(probeRes.output).toMatchObject({
      ok: true,
      action: 'media_bilibili_probe',
      bvid: 'BV19E411D78Q',
      page: 86,
      subtitleState: 'available',
      defaultLan: 'ai-zh',
    });

    const { ctx: addCtx } = makeExecContext({
      study_context: {
        sessionId: 'sess_bili_test',
        spaceId: 'grp_408_net',
        workspaceId: null,
        runtimeRootId: null,
        rootFolderId: spaceFolder.id,
        folderIds: [spaceFolder.id],
        spaceRootFolderPath: '/408 计算机网络',
        contextLabel: '408 计算机网络',
        memoryFolderId: 'mem_fld_net',
        memoryScope: 'space_isolated',
        mountedResourceIds: [],
      },
    });
    const addRes = await executor.execute(
      {
        id: 'call_add',
        name: 'builtin-media_bilibili_add',
        arguments: {
          input: 'https://www.bilibili.com/video/BV19E411D78Q?p=86',
        },
      },
      addCtx,
    );
    expect(addRes.success).toBe(true);
    const output = addRes.output as Record<string, unknown>;
    expect(output).toMatchObject({
      ok: true,
      action: 'media_bilibili_add',
      status: 'imported',
      bvid: 'BV19E411D78Q',
      page: 86,
      folderId: spaceFolder.id,
      placement: 'canonical',
      subtitleImported: true,
      segments: 2,
      subtitleState: 'available',
    });
    const fileId = String(output.fileId);
    expect(output.citationFormat).toBe(`[媒体@${fileId}:mm:ss]`);
    expect(repos.folders.getFolderItemByItemId(conn, 'file', fileId)?.folderId).toBe(spaceFolder.id);
    expect(onItemSaved).toHaveBeenCalledTimes(1);
    expect(emitCreated).toHaveBeenCalledTimes(1);
  });

  it('saves playable link item with honest login_required receipt when unauthenticated, and mounts zero-copy across spaces', async () => {
    const folderA = newFolder('法考刑法');
    const folderB = newFolder('二战复盘');
    repos.folders.createFolder(conn, folderA);
    repos.folders.createFolder(conn, folderB);

    const deps: BilibiliToolExecutorDeps = {
      database: () => database,
      repos: () => repos,
      withLookup: async (run) =>
        run(async () => {
          const lookup = makeFakeLookup({
            bvid: 'BV12J41187aC',
            page: 34,
            subtitleState: 'login_required',
            hasSubtitleTrack: false,
          });
          const client = {
            subtitleBytes: vi.fn(async () => {
              throw new MediaError('Bilibili', 'B 站接口要求登录账号后才能拉取字幕', 'bilibili-login-required');
            }),
          } as unknown as BiliLookupClient;
          return { lookup, client, route: 'native' };
        }),
      onItemSaved: vi.fn(),
      emitCreated: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    };

    const executor = new BilibiliToolExecutor(deps);
    const { ctx: ctxA } = makeExecContext();
    const firstAdd = await executor.execute(
      {
        id: 'call_unauth_1',
        name: 'builtin-media_bilibili_add',
        arguments: {
          input: 'https://www.bilibili.com/video/BV12J41187aC?p=34',
          folder_id: folderA.id,
          space_id: 'grp_law',
        },
      },
      ctxA,
    );
    expect(firstAdd.success).toBe(true);
    const out1 = firstAdd.output as Record<string, unknown>;
    expect(out1).toMatchObject({
      status: 'imported',
      bvid: 'BV12J41187aC',
      page: 34,
      folderId: folderA.id,
      placement: 'canonical',
      subtitleImported: false,
      segments: 0,
      subtitleState: 'login_required',
    });
    expect(String(out1.subtitleNotice)).toContain('登录');

    // Re-importing the same Bilibili lecture into a second space mounts it zero-copy without stealing from folderA
    const secondAdd = await executor.execute(
      {
        id: 'call_unauth_2',
        name: 'builtin-media_bilibili_add',
        arguments: {
          input: 'https://www.bilibili.com/video/BV12J41187aC?p=34',
          folder_id: folderB.id,
          space_id: 'grp_review',
        },
      },
      ctxA,
    );
    expect(secondAdd.success).toBe(true);
    const out2 = secondAdd.output as Record<string, unknown>;
    expect(out2).toMatchObject({
      status: 'reused',
      fileId: out1.fileId,
      folderId: folderB.id,
      placement: 'mounted',
    });
    expect(repos.folders.getFolderItemByItemId(conn, 'file', String(out1.fileId))?.folderId).toBe(folderA.id);
  });

  it('parses Windows .url and macOS .webloc Bilibili shortcuts while rejecting non-Bilibili shortcuts', () => {
    const winShortcut = new TextEncoder().encode(
      '[InternetShortcut]\r\nURL=https://www.bilibili.com/video/BV1YE411D7nH?p=57\r\n',
    );
    const macWebloc = new TextEncoder().encode(
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>URL</key><string>https://b23.tv/abcDEF123</string></dict></plist>',
    );
    const otherShortcut = new TextEncoder().encode(
      '[InternetShortcut]\nURL=https://example.com/course\n',
    );

    const url1 = extractUrlFromShortcutBytes('王道OS页面置换.url', winShortcut);
    expect(url1).toBe('https://www.bilibili.com/video/BV1YE411D7nH?p=57');
    expect(isBilibiliLectureShortcutUrl(url1!)).toBe(true);

    const url2 = extractUrlFromShortcutBytes('李沐Transformer.webloc', macWebloc);
    expect(url2).toBe('https://b23.tv/abcDEF123');
    expect(isBilibiliLectureShortcutUrl(url2!)).toBe(true);

    const url3 = extractUrlFromShortcutBytes('其他网站.url', otherShortcut);
    expect(url3).toBe('https://example.com/course');
    expect(isBilibiliLectureShortcutUrl(url3!)).toBe(false);
  });
});
