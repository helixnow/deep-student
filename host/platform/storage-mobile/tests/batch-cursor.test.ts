import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '../../storage/database.ts';
import { BatchItemError, batchDiagnostics, runTextBatch, runKeyedBatch } from '../batch-cursor.ts';

const dirs: string[] = [];
function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'batch-'));
  dirs.push(dir);
  return join(dir, 'data.sqlite');
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function open(path: string) {
  return new SqliteDatabase({ path, name: 'batch', profile: {} });
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

it('commits each outcome once across reopens and preserves large and malformed source bytes', async () => {
  const path = tempPath();
  const raw = ['true', JSON.stringify('x'.repeat(8 * 1024 * 1024) + '尾'), '{"broken":',
    JSON.stringify({ text: 'y'.repeat(8 * 1024 * 1024) }), 'false'];
  const source = open(path);
  source.exec('CREATE TABLE input(id TEXT PRIMARY KEY, body TEXT); CREATE TABLE output(id TEXT PRIMARY KEY, digest TEXT)');
  raw.forEach((body, index) => source.run('INSERT INTO input VALUES(?1,?2)', [String(index), body]));
  source.close();

  const seen: string[] = [];
  for (let i = 0; i <= raw.length; i++) {
    const conn = open(path);
    try {
      const run = runTextBatch({
        conn, job: 'copy', table: 'input', keyColumn: 'id', bodyColumn: 'body',
        apply(value, key, original) {
          seen.push(key);
          expect(hash(JSON.stringify(value))).toBe(hash(original));
          conn.run('INSERT INTO output VALUES(?1,?2)', [key, hash(original)]);
        },
        onCommitted() { throw new Error('restart'); },
      });
      if (i < raw.length) await expect(run).rejects.toThrow('restart');
      else await expect(run).resolves.toMatchObject({ last_key: '4', completed: 4, isolated: 1 });
      expect(batchDiagnostics(conn, 'copy')).toEqual(i < 2 ? [] : [{ key: '2', code: 'invalid_json', attempts: 1 }]);
      expect(conn.pluck('SELECT COUNT(*) FROM output')).toBe(seen.length);
      if (i === raw.length) {
        raw.forEach((body, index) => {
          expect(hash(conn.pluck<string>('SELECT body FROM input WHERE id=?1', [String(index)])!)).toBe(hash(body));
          expect(conn.pluck('SELECT digest FROM output WHERE id=?1', [String(index)])).toBe(index === 2 ? undefined : hash(body));
        });
      }
    } finally { conn.close(); }
  }
  expect(seen).toEqual(['0', '1', '3', '4']);
});

it('bounds consecutive crashes before a body read, then advances without reading it again', async () => {
  let path = tempPath();
  const reads: string[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const conn = open(path);
    try {
      const run = runKeyedBatch({
        conn, job: 'resume', maxAttempts: 2,
        next: after => after === null ? 'a' : after === 'a' ? 'b' : after === 'b' ? 'c' : undefined,
        read(key) {
          reads.push(key);
          if (key === 'b') {
            // Restart from exactly what was durable when the reader was interrupted.
            path = tempPath();
            conn.run('VACUUM INTO ?1', [path]);
            throw new Error('restart');
          }
          return key;
        },
        apply() {},
      });
      if (attempt < 2) await expect(run).rejects.toThrow('restart');
      else {
        await expect(run).resolves.toMatchObject({ last_key: 'c', completed: 2, isolated: 1 });
        expect(batchDiagnostics(conn, 'resume')).toEqual([{ key: 'b', attempts: 2, code: 'interrupted' }]);
      }
    } finally { conn.close(); }
  }
  expect(reads).toEqual(['a', 'b', 'b', 'c']);
});

it('rolls back partial writes and never consumes the crash budget for a reported storage failure', async () => {
  const conn = open(':memory:');
  try {
    conn.exec('CREATE TABLE output(id TEXT PRIMARY KEY)');
    let unavailable = true;
    const run = () => runKeyedBatch({
      conn, job: 'index', maxAttempts: 1,
      next: after => after === null ? 'a' : after === 'a' ? 'b' : undefined,
      read: key => key,
      apply(key) {
        conn.run('INSERT INTO output VALUES(?1)', [key]);
        if (unavailable) throw new Error('offline');
        if (key === 'a') throw new BatchItemError('invalid_metadata');
      },
    });
    await expect(run()).rejects.toThrow('offline');
    expect(conn.pluck('SELECT COUNT(*) FROM output')).toBe(0);
    unavailable = false;
    await expect(run()).resolves.toMatchObject({ completed: 1, isolated: 1 });
    expect(conn.all('SELECT * FROM output')).toEqual([{ id: 'b' }]);
    expect(batchDiagnostics(conn, 'index')).toEqual([{ key: 'a', attempts: 1, code: 'invalid_metadata' }]);
  } finally { conn.close(); }
});
