/**
 * FTP listing/date decoding (ftp.rs:99-380).
 *
 * Pure parsing extracted from `ftp.ts` so the transport/session module stays focused
 * on wire behaviour. `ftp.ts` re-exports this surface, so existing importers and the
 * production `FtpStorage` listing path keep using the same implementation.
 */

import { parseRfc3339, type ParsedDateTime } from '../../../platform/time/index.ts';

export interface FtpListEntry {
  name: string;
  isDir: boolean;
  size: number;
  /** Epoch milliseconds. */
  modified: number;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** MLSD facts end at the first "; " separator. All subsequent characters,
 * including spaces and semicolons, belong to the remote file name. */
export function parseMlsxLine(line: string): FtpListEntry | null {
  const separator = line.indexOf('; ');
  if (separator <= 0) return null;
  const tokens = line.slice(0, separator).split(';');
  let name = line.slice(separator + 2);
  if (!name) return null;
  let isDir = false;
  let size = 0;
  let modified = 0;
  for (const token of tokens) {
    const equals = token.indexOf('=');
    if (equals <= 0) return null;
    const key = token.slice(0, equals).toLowerCase();
    if (/\s/.test(key)) return null;
    const value = token.slice(equals + 1);
    if (key === 'type') {
      const normalized = value.toLowerCase();
      if (normalized === 'dir') isDir = true;
      else if (normalized === 'cdir' || normalized === 'pdir') {
        isDir = true;
        name = normalized === 'cdir' ? '.' : '..';
      }
      else if (normalized === 'file') isDir = false;
      else if (normalized === 'link') isDir = false;
      else return null;
    } else if (key === 'size') {
      if (!/^\d+$/.test(value)) return null;
      size = Number(value);
      if (!Number.isSafeInteger(size)) return null;
    } else if (key === 'modify') {
      const parsed = parseMlsxDateTime(value);
      if (parsed === null) return null;
      // RFC 3659 permits fractional seconds. Retain subsecond precision
      // without changing chrono's existing leap-second/epoch projection.
      const timestampMillis = (parsed.epochNanos - BigInt(parsed.nanos)) / 1_000_000n;
      const milliseconds = Math.floor((parsed.nanos % 1_000_000_000) / 1_000_000);
      modified = timestampMillis < 0n ? 0 : Number(timestampMillis) + milliseconds;
    }
  }
  return { name, isDir, size, modified };
}

/** Decode the existing compact UTC syntax through the shared chrono primitive. */
function parseMlsxDateTime(value: string): ParsedDateTime | null {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?$/.exec(value);
  if (!match) return null;
  return parseRfc3339(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${match[7] ?? ''}Z`);
}

/** Compact UTC timestamp reduced to epoch milliseconds for MDTM. */
export function parseMlsxTimestamp(value: string): number | null {
  return parseMlsxDateTime(value)?.millis ?? null;
}

const POSIX_LS_RE = /^([-ld])([-rwxsStT]{9})\s+(\d+)\s+([^ ]+)\s+([^ ]+)\s+(\d+)\s+([^ ]+\s+\d{1,2}\s+(?:\d{1,2}:\d{1,2}|\d{4}))\s+(.+)$/;
const DOS_LS_RE = /^(\d{2}-\d{2}-\d{2}\s+\d{2}:\d{2}\s*[AP]M)\s+(<DIR>)?([\d,]*)\s+(.+)$/;

/** suppaftp `ListParser::parse_posix` (list.rs:196). */
export function parsePosixLine(line: string): FtpListEntry | null {
  const match = POSIX_LS_RE.exec(line);
  if (!match) return null;
  const type = match[1]!;
  if (type !== '-' && type !== 'd' && type !== 'l') return null;
  const size = Number(match[6]);
  if (!Number.isFinite(size)) return null;
  const modified = parseLsTime(match[7]!.trim());
  if (modified === null) return null;
  let name = match[8]!;
  if (type === 'l') {
    const arrow = name.indexOf(' -> ');
    if (arrow >= 0) name = name.slice(0, arrow);
  }
  return { name, isDir: type === 'd', size, modified };
}

/** suppaftp `parse_lstime`: `%b %d %Y`, else `%b %d %H:%M` with the current UTC year. */
export function parseLsTime(value: string): number | null {
  const parts = value.split(/\s+/);
  if (parts.length !== 3) return null;
  const month = MONTHS.indexOf(parts[0]!.toLowerCase());
  if (month < 0) return null;
  const day = Number(parts[1]);
  if (!Number.isFinite(day)) return null;
  const last = parts[2]!;
  if (/^\d{4}$/.test(last)) return Date.UTC(Number(last), month, day);
  const clock = /^(\d{1,2}):(\d{1,2})$/.exec(last);
  if (!clock) return null;
  return Date.UTC(new Date().getUTCFullYear(), month, day, Number(clock[1]), Number(clock[2]));
}

/** suppaftp `ListParser::parse_dos` (list.rs:280). */
export function parseDosLine(line: string): FtpListEntry | null {
  const match = DOS_LS_RE.exec(line);
  if (!match) return null;
  const modified = parseDosTime(match[1]!);
  if (modified === null) return null;
  const isDir = match[2] !== undefined;
  const size = isDir ? 0 : Number((match[3] ?? '0').replace(/,/g, ''));
  if (!Number.isFinite(size)) return null;
  return { name: match[4]!, isDir, size, modified };
}

export function parseDosTime(value: string): number | null {
  const match = /^(\d{2})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})\s*([AP]M)$/.exec(value.trim());
  if (!match) return null;
  const year = 2000 + Number(match[3]);
  let hour = Number(match[4]) % 12;
  if (match[6] === 'PM') hour += 12;
  return Date.UTC(year, Number(match[1]) - 1, Number(match[2]), hour, Number(match[5]));
}

/** Recognize MLSD facts first, then the POSIX and DOS LIST formats. Unknown
 * formats are rejected so callers never mistake an unreadable listing for an empty root. */
export function parseListEntry(line: string): FtpListEntry | null {
  return parseMlsxLine(line) ?? parsePosixLine(line) ?? parseDosLine(line);
}
