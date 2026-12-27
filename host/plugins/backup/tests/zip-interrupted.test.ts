import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { quarantineInterruptedWrites } from '../src/zip/shared.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('removes only interrupted writes owned by the resumed import, including a previous quarantine', async () => {
  const root = mkdtempSync(join(tmpdir(), 'zip-resume-'));
  roots.push(root);
  const job = randomUUID();
  const stage = join(root, job);
  mkdirSync(join(stage, 'assets'), { recursive: true });
  const label = () => `.${job}.${randomUUID()}.interrupted`;
  const previous = join(root, label());
  writeFileSync(previous, 'old fragment');
  const directory = label();
  mkdirSync(join(root, directory));
  const retained = [
    `.${randomUUID()}.${randomUUID()}.interrupted`,
    `.${job}.extra.${randomUUID()}.interrupted`,
    `.${job}.${'a'.repeat(36)}.interrupted`,
    label() + '.saved',
  ];
  for (const name of retained) writeFileSync(join(root, name), 'other');
  writeFileSync(join(stage, 'complete'), 'ok');
  writeFileSync(join(stage, `.part.${randomUUID()}.tmp`), 'incomplete');
  writeFileSync(join(stage, 'assets', `.image.png.${randomUUID()}.tmp`), 'incomplete');
  await quarantineInterruptedWrites(stage);
  await quarantineInterruptedWrites(stage);
  expect(existsSync(previous)).toBe(false);
  expect(readdirSync(root).sort()).toEqual([job, directory, ...retained].sort());
  for (const name of retained) expect(readFileSync(join(root, name), 'utf8')).toBe('other');
  expect(readdirSync(stage).sort()).toEqual(['assets', 'complete']);
  expect(readFileSync(join(stage, 'complete'), 'utf8')).toBe('ok');
  expect(readdirSync(join(stage, 'assets'))).toEqual([]);
});
