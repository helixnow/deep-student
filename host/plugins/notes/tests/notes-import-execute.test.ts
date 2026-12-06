import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ExecutionContext } from '../../../kernel/agent-api.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import paths from '../../../platform/paths/index.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import notes from '../index.ts';
import { configureNotesRepository, noteRepository } from '../repository/notes.ts';
import {
  NotesImportExecutor, normalizeRuntimeRelativePath, resolveStagedFileInTempRoot,
  type NotesImportExecutorPorts,
} from '../src/notes-import-tool.ts';
import { setNotesLocalRuntime } from '../src/local-runtime.ts';
import { nodeNotesLocalRuntime } from '../src/local-runtime.node.ts';
import { buildZip } from './zip-fixture.ts';

// This suite drives the executor directly instead of installing the plugin.
beforeAll(() => { setNotesLocalRuntime(nodeNotesLocalRuntime); });
afterAll(() => { setNotesLocalRuntime(null); });

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'notes-import-executor-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function executor(root: string): NotesImportExecutor {
  const ports: NotesImportExecutorPorts = {
    conn: () => ({} as SqlExecutor),
    settings: () => ({} as SettingsStore),
    baseDir: root,
  };
  return new NotesImportExecutor(ports);
}

function context(root: string): ExecutionContext {
  return {
    ids: { sessionId: 'session-1', messageId: 'message-1', blockId: 'block-1', toolCallId: 'call-1', round: 0 },
    runtimeRoots: { tempRoot: () => root },
    host: { hasFrontend: () => false, emit: () => undefined },
    isCancelled: () => false,
  } as unknown as ExecutionContext;
}

function call(args: Record<string, unknown>) {
  return { id: 'call-1', name: 'builtin-notes_import', arguments: args };
}

async function failure(args: Record<string, unknown>, root: string): Promise<string> {
  const result = await executor(root).execute(call(args), context(root));
  expect(result.success).toBe(false);
  expect(result.output).toBeNull();
  return result.error!;
}

describe('notes_import_executor execute', () => {
  it('rejects_non_temp_root_id', async () => {
    const root = tempRoot();
    await expect(failure({ root_id: 'workspace', relative_path: 'a.zip' }, root))
      .resolves.toBe("notes_import only accepts root_id=temp (staged attachments), got 'workspace'");
  });

  it('rejects_missing_relative_path', async () => {
    const root = tempRoot();
    await expect(failure({ root_id: 'temp' }, root))
      .resolves.toBe("Missing 'relative_path' parameter (use the path returned by attachment_stage)");
  });

  it('rejects_unknown_conflict_strategy_before_import', async () => {
    const root = tempRoot();
    await expect(failure({ relative_path: 'a.zip', conflict_strategy: 'bogus' }, root))
      .resolves.toBe("Invalid conflict_strategy 'bogus': expected skip, overwrite or merge_keep_newer");
  });

  it('rejects_parent_dir_traversal', async () => {
    const root = tempRoot();
    await expect(failure({ relative_path: '../evil.zip' }, root))
      .resolves.toBe('Parent directory traversal is not allowed');
  });

  it('rejects_absolute_path', async () => {
    const root = tempRoot();
    await expect(failure({ relative_path: '/tmp/evil.zip' }, root))
      .resolves.toBe('Path must be relative to the selected runtime root');
  });

  it('rejects_symlinked_staged_file', async () => {
    const root = tempRoot();
    const outside = tempRoot();
    const target = join(outside, 'outside.zip');
    writeFileSync(target, 'zip');
    symlinkSync(target, join(root, 'link.zip'));
    await expect(failure({ relative_path: 'link.zip' }, root))
      .resolves.toBe('Staged path must be a regular file');
  });

  it('reports_missing_staged_file', async () => {
    const root = tempRoot();
    await expect(failure({ relative_path: 'missing.zip' }, root))
      .resolves.toBe('Staged file not found: missing.zip');
  });

  it('normalizes_safe_nested_paths_and_accepts_regular_files', () => {
    expect(normalizeRuntimeRelativePath(' . ')).toBe('');
    expect(normalizeRuntimeRelativePath('a/./b.zip')).toBe('a/b.zip');
    const root = tempRoot();
    mkdirSync(join(root, 'nested'));
    const file = join(root, 'nested', 'ok.zip');
    writeFileSync(file, 'zip');
    expect(resolveStagedFileInTempRoot(root, 'nested/ok.zip')).toBe(realpathSync.native(file));
  });

  it('imports_staged_obsidian_vault_zip_with_root_note_folders_props_and_assets', async () => {
    const stagedRoot = tempRoot();
    const host = await createTestHost();
    const dataRoot = mkdtempSync(join(host.app.dataDir, 'notes-import-exec-e2e-'));
    const storage = createStorageService({ baseDir: dataRoot, dataLocalDir: dataRoot });
    try {
      await storage.migrations.runAll();
      const settings = createSettingsStore({
        db: () => storage.database('mistakes'),
        secureStore: () => null,
        isSensitiveKey: () => false,
      });
      host.ctx.provide('storage', storage);
      host.ctx.provide('settings', settings);
      await host.install(paths, vfsRepos, notes);

      const enc = (text: string) => new TextEncoder().encode(text);
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const zipBytes = buildZip([
        {
          name: 'README.md',
          bytes: enc('---\ntags: [welcome]\nstudy_course: 导论\n---\n知识库首页'),
        },
        {
          name: 'Math/微积分 a1b2c3d4e5f678901234567890abcdef.md',
          bytes: enc('极限定理 ![[plot.png]]'),
        },
        {
          name: 'Attachments/plot.png',
          bytes: png,
        },
      ]);
      writeFileSync(join(stagedRoot, 'vault.zip'), zipBytes);

      const realExecutor = new NotesImportExecutor({
        conn: () => storage.database('vfs'),
        settings: () => settings,
        baseDir: storage.locations.activeDir,
      });
      const result = await realExecutor.execute(
        call({ relative_path: 'vault.zip', conflict_strategy: 'overwrite' }),
        context(stagedRoot),
      );
      expect(result.success).toBe(true);
      const payload = (typeof result.output === 'string'
        ? JSON.parse(result.output)
        : result.output) as {
        note_count: number;
        attachment_count: number;
      };
      expect(payload.note_count).toBe(2);
      expect(payload.attachment_count).toBe(1);

      const db = storage.database('vfs');
      const listed = noteRepository.listNotes(null, 10, 0, db);
      const readme = listed.find((n) => n.title === 'README');
      const calc = listed.find((n) => n.title === '微积分');
      expect(readme?.props).toEqual({ study_course: '导论' });
      expect(readme?.tags).toEqual(['welcome']);
      expect(calc).toBeDefined();
      expect(noteRepository.getNoteLocation(calc!.id, db)?.folderPath).toBe('Math');
      const calcBody = noteRepository.getNoteContent(calc!.id, db) ?? '';
      const assetMatch = calcBody.match(/\((notes_assets\/[^)]+)\)/);
      expect(assetMatch).not.toBeNull();
      expect(existsSync(join(storage.locations.activeDir, assetMatch![1]!))).toBe(true);
    } finally {
      configureNotesRepository(null);
      setNotesLocalRuntime(nodeNotesLocalRuntime);
      await host.dispose();
      storage.dispose();
    }
  }, 120000);
});
