import type { Row, SqlValue } from '../../../platform/storage/api.ts';
import type { VfsRepositoryError } from '../types/common.ts';
import { databaseMessage } from './errors.ts';

function valueKind(value: SqlValue | undefined): string {
  if (value === null || value === undefined) return 'Null';
  if (typeof value === 'string') return 'Text';
  if (typeof value === 'number') return Number.isInteger(value) ? 'Integer' : 'Real';
  if (typeof value === 'bigint') return 'Integer';
  return 'Blob';
}

export function columnError(index: number, name: string, value: SqlValue | undefined): VfsRepositoryError {
  return databaseMessage(`Invalid column type ${valueKind(value)} at index: ${index}, name: ${name}`);
}

// Lenient metadata fields treat a malformed value like a missing value.
export function textOrNull(value: SqlValue | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

// For number-valued fields only. Use exactInteger from sql-integers.ts for lossless i64 reads.
export function integerOrNull(value: SqlValue | undefined): number | null {
  const number = typeof value === 'bigint' ? Number(value) : value;
  return typeof number === 'number' && Number.isInteger(number) ? number : null;
}

// Strict readers report the original column type even for malformed optional fields.
export function readOptionalText(row: Row, name: string, index: number): string | null {
  const value = row[name];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw columnError(index, name, value);
  return value;
}

export function readOptionalInteger(row: Row, name: string, index: number): number | null {
  const value = row[name];
  if (value === null || value === undefined) return null;
  const number = integerOrNull(value);
  if (number === null) throw columnError(index, name, value);
  return number;
}

export function readText(row: Row, name: string, index: number): string {
  const text = readOptionalText(row, name, index);
  if (text === null) throw columnError(index, name, null);
  return text;
}

export function readInteger(row: Row, name: string, index: number): number {
  const number = readOptionalInteger(row, name, index);
  if (number === null) throw columnError(index, name, null);
  return number;
}
