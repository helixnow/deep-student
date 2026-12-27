import { logWarn } from './logger.ts';
import { StorageError } from '../../../platform/storage/api.ts';
import { VfsRepositoryError } from '../types/common.ts';

export function databaseMessage(message: string, cause?: unknown): VfsRepositoryError {
  return new VfsRepositoryError('VFS_STORAGE', `Database error: ${message}`, undefined, cause);
}

export function invalidArgument(param: string, reason: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_INVALID_ARGUMENT', `Invalid argument '${param}': ${reason}`, { param });
}

export function invalidState(message: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_INVALID_OPERATION', `INVALID_STATE: ${message}`);
}

export function notFound(resourceType: string, id: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_NOT_FOUND', `${resourceType} not found: ${id}`, { resourceType, id });
}

export function internalError(message: string): VfsRepositoryError {
  return new VfsRepositoryError('VFS_INTERNAL', message);
}

export function databaseResult<T>(run: () => T): T {
  try { return run(); }
  catch (error) {
    if (error instanceof StorageError) {
      throw databaseMessage(error.message, error);
    }
    throw error;
  }
}

export function rollbackIgnoringFailure(conn: { exec(sql: string): void }): void {
  try { conn.exec('ROLLBACK'); }
  catch (error) { logWarn('[VFS] Rollback failed:', error); }
}
