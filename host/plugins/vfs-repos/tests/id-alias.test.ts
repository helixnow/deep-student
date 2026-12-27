import { describe, expect, it } from 'vitest';
import { StorageError, type SqlExecutor } from '../../../platform/storage/api.ts';
import { VfsRepositoryError } from '../types/common.ts';
import { resolveAliasWithLookup, resolveFileAlias } from '../repository/id-alias.ts';

describe('id_alias.rs', () => {
  it('follows chains and preserves the original ID for any cycle', () => {
    const aliases = new Map([['a', 'b'], ['b', 'c']]);
    expect(resolveAliasWithLookup('files', 'a', id => aliases.get(id) ?? null)).toBe('c');
    aliases.set('c', 'b');
    expect(resolveAliasWithLookup('files', 'a', id => aliases.get(id) ?? null)).toBe('a');
    expect(resolveAliasWithLookup('files', 'unknown', id => aliases.get(id) ?? null)).toBe('unknown');
  });
  it.each(['schema', 'lookup'])('classifies a failed %s read and retains its cause', stage => {
    const failure = new StorageError('TX_CLOSED', 'database closed');
    const conn = {
      pluck(sql: string) {
        if (stage === 'lookup' && sql.includes('FROM sqlite_master')) return 1;
        throw failure;
      },
    } as unknown as SqlExecutor;
    const resolve = () => resolveFileAlias(conn, 'files', 'file_1');
    expect(resolve).toThrow(VfsRepositoryError);
    expect(resolve).toThrow(expect.objectContaining({ code: 'VFS_STORAGE', cause: failure }));
  });
  it('does not classify unrelated failures as storage errors', () => {
    const failure = new TypeError('unexpected call');
    const conn = { pluck() { throw failure; } } as unknown as SqlExecutor;
    const resolve = () => resolveFileAlias(conn, 'files', 'file_1');
    expect(resolve).toThrow(expect.objectContaining({ cause: failure }));
    expect(resolve).not.toThrow(VfsRepositoryError);
  });
  it('propagates lookup errors unchanged', () => {
    const error = new Error('lookup failed');
    expect(() => resolveAliasWithLookup('files', 'a', () => { throw error; })).toThrow(error);
  });
});
