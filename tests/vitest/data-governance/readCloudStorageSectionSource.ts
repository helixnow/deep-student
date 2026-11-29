import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 读取 CloudStorageSection 及其拆分后的 `cloud-sync/` 子模块源码，
 * 用于源码静态契约断言（保持与单文件时期完全一致的断言覆盖面）。
 */
export function readCloudStorageSectionSource(): string {
  const root = process.cwd();
  const entry = readFileSync(
    resolve(root, 'src/features/settings/components/CloudStorageSection.tsx'),
    'utf-8',
  );
  const subDir = resolve(root, 'src/features/settings/components/cloud-sync');
  const subFiles = readdirSync(subDir)
    .filter((name) => /\.(ts|tsx)$/.test(name))
    .sort();
  return [
    entry,
    ...subFiles.map((name) => readFileSync(resolve(subDir, name), 'utf-8')),
  ].join('\n');
}
