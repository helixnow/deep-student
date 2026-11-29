import { afterEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  FileManagerExecutor, canClaimCompleteSuccess, convertContent, normalizeFilePath,
  parseRequestedItem, serializePlanPreview, sha256Json, validateRequestedItem,
  type BatchManifest, type PlannedItem, type PlanPreview,
} from '../src/tools/file-manager.ts';

const dirs: string[] = [];
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'l05-file-manager-')));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('normalization_rejects_absolute_escape_and_hidden_paths', () => {
  expect(normalizeFilePath('reports/./a.json', 'source')).toBe('reports/a.json');
  for (const unsafePath of [
    '../secret',
    '/tmp/file',
    '.env',
    '.env.local',
    'a/.hidden/file',
    'a\\..\\secret',
    'credentials.json',
    'config/credentials.json',
    'keys/private.pem',
    'tls/server.key',
    'ssh/id_rsa',
    'ssh/id_ed25519',
    'auth/my_private_key.txt',
    'gcp/service-account-prod.json',
    'node_modules/pkg/index.js',
  ]) {
    expect(() => normalizeFilePath(unsafePath, 'source'), unsafePath).toThrow();
  }
});

it('validate_requested_item_rejects_renaming_moving_or_deleting_sensitive_credentials', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'keys'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'credentials.json'), '{"token":"secret"}');
  fs.writeFileSync(path.join(dir, 'keys', 'private.pem'), '-----BEGIN PRIVATE KEY-----');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'safe note');

  // Cannot rename credentials.json -> notes2.txt to bypass read protections
  expect(() => validateRequestedItem(parseRequestedItem({
    item_id: 'rename-cred',
    operation: 'rename',
    source_path: 'credentials.json',
    destination_path: 'notes2.txt',
  }), dir)).toThrow(/protected credential/i);

  // Cannot move keys/private.pem -> public/key.txt
  expect(() => validateRequestedItem(parseRequestedItem({
    item_id: 'move-pem',
    operation: 'move',
    source_path: 'keys/private.pem',
    destination_path: 'public/key.txt',
  }), dir)).toThrow(/protected credential/i);

  // Cannot delete credentials.json or keys/private.pem
  expect(() => validateRequestedItem(parseRequestedItem({
    item_id: 'del-cred',
    operation: 'delete',
    source_path: 'credentials.json',
  }), dir)).toThrow(/protected credential/i);
  expect(() => validateRequestedItem(parseRequestedItem({
    item_id: 'del-pem',
    operation: 'delete',
    source_path: 'keys/private.pem',
  }), dir)).toThrow(/protected credential/i);

  // Cannot format-convert credentials.json into a readable filename
  expect(() => validateRequestedItem(parseRequestedItem({
    item_id: 'convert-cred',
    operation: 'format_convert',
    source_path: 'credentials.json',
    destination_path: 'dump.json',
    format: 'json_pretty',
  }), dir)).toThrow(/protected credential/i);

  // Cannot rename a normal file onto a protected credential filename
  expect(() => validateRequestedItem(parseRequestedItem({
    item_id: 'dest-pem',
    operation: 'rename',
    source_path: 'notes.txt',
    destination_path: 'server.pem',
  }), dir)).toThrow(/protected credential/i);
});

it('preview_hash_binds_expected_hashes_and_destination', () => {
  const preview: PlanPreview = {
    schemaVersion: 1,
    rootId: 'workspace',
    items: [{
      itemId: 'one',
      operation: 'rename',
      sourcePath: 'a.txt',
      destinationPath: 'b.txt',
      expectedCurrentHash: 'a'.repeat(64),
      sizeBytes: 1,
    }],
  };
  const hash = (value: PlanPreview): string => sha256Json(serializePlanPreview(value));
  const first = hash(preview);
  const item = preview.items[0] as PlannedItem;
  item.destinationPath = 'c.txt';
  expect(first).not.toBe(hash(preview));
  item.destinationPath = 'b.txt';
  item.expectedCurrentHash = 'b'.repeat(64);
  expect(first).not.toBe(hash(preview));
});

it('delete_trash_path_is_backend_derived', () => {
  const requested = parseRequestedItem({
    item_id: 'one',
    operation: 'delete',
    source_path: 'a.txt',
    destination_path: 'chosen/by/model',
  });
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  expect(() => validateRequestedItem(requested, dir)).toThrow();
});

it('conversions_are_deterministic', () => {
  const dir = tmp();
  const jsonPath = path.join(dir, 'a.json');
  fs.writeFileSync(jsonPath, '{"b":2,"a":1}');
  const pretty = convertContent(jsonPath, 'json_pretty');
  expect(pretty.equals(convertContent(jsonPath, 'json_pretty'))).toBe(true);
  expect(pretty.toString('utf8')).toContain('\n');
});

it('manifest_never_claims_partial_success', () => {
  const manifest: BatchManifest = {
    manifestId: 'one',
    expectedItems: 2,
    observedItems: 2,
    coverageComplete: true,
    truncated: false,
    items: [
      {
        itemId: 'a',
        status: 'succeeded',
        attempts: 1,
      },
      {
        itemId: 'b',
        status: 'failed',
        attempts: 1,
        error: 'conflict',
      },
    ],
  };
  expect(canClaimCompleteSuccess(manifest)).toBe(false);
});

it('sensitivity_and_concurrency_match_product_contract', () => {
  const executor = new FileManagerExecutor();
  expect(executor.sensitivityLevel('builtin-file_manager_plan')).toBe('low');
  expect(executor.concurrencyClass('builtin-file_manager_plan')).toBe('read_only');
  for (const tool of ['builtin-file_manager_commit', 'builtin-file_manager_restore']) {
    expect(executor.sensitivityLevel(tool)).toBe('medium');
    expect(executor.concurrencyClass(tool)).toBe('serial');
  }
});
