import type { EditorInput } from '@deepseek-ai/libreoffice-kit/editor';
import type {
  OfficeAction, OfficeFormat, OfficeInput, OfficePresentationControl, OfficeRect, OfficeRequest,
} from '../../../../contracts/office-document.ts';
import { AppError, CommandError } from '../../../platform/errors/api.ts';

type DiskSource = { path: string } | { fileId: string };
type DiskRequest = DiskSource & { format: OfficeFormat } & (
  | { op: 'open'; readOnly?: true }
  | { op: 'convert'; priority?: 'foreground' | 'background' }
);
export type OfficeSourceRequest = DiskRequest | Extract<OfficeRequest, { op: 'open' | 'convert' }>;

// Inline requests, snapshots and frames still have to fit the IPC transport.
export const MAX_DOCUMENT_BYTES = 48 * 1024 * 1024;
const MAX_TWIPS = 0x7fff_ffff;
const COMMANDS = new Set(['Undo', 'Redo', 'SelectAll', 'Bold', 'Italic', 'Underline']);

function check(condition: unknown): asserts condition {
  if (!condition) throw new CommandError(AppError.validation('OFFICE_INVALID_REQUEST'));
}

function fields(value: unknown, ...names: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).every(key => names.includes(key)));
}

function integer(value: unknown, min: number, max: number): asserts value is number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max);
}

function pixels(target: { pixelWidth: number; pixelHeight: number }): void {
  integer(target.pixelWidth, 1, 4096);
  integer(target.pixelHeight, 1, 4096);
  check(target.pixelWidth * target.pixelHeight <= 8 * 1024 * 1024);
}

function area(rect: OfficeRect, ...extra: string[]): void {
  fields(rect, 'x', 'y', 'width', 'height', ...extra);
  integer(rect.x, 0, MAX_TWIPS);
  integer(rect.y, 0, MAX_TWIPS);
  integer(rect.width, 1, MAX_TWIPS - rect.x);
  integer(rect.height, 1, MAX_TWIPS - rect.y);
}

function playback(control: OfficePresentationControl): void {
  check(control && typeof control === 'object');
  switch (control.action) {
    case 'start':
      fields(control, 'action', 'pixelWidth', 'pixelHeight', 'part');
      pixels(control);
      integer(control.part, 0, MAX_TWIPS);
      break;
    case 'resize':
      fields(control, 'action', 'pixelWidth', 'pixelHeight');
      pixels(control);
      break;
    case 'goto':
      fields(control, 'action', 'part');
      integer(control.part, 0, MAX_TWIPS);
      break;
    case 'pause':
      fields(control, 'action', 'paused');
      check(typeof control.paused === 'boolean');
      break;
    case 'next': case 'previous': case 'stop':
      fields(control, 'action');
      break;
    default: check(false);
  }
}

function inputBytes(event: OfficeInput): number {
  check(event && typeof event === 'object');
  switch (event.op) {
    case 'paste': case 'composition': {
      if (event.op === 'composition') {
        fields(event, 'op', 'type', 'text');
        check(event.type === 0 || event.type === 2);
      } else {
        fields(event, 'op', 'text');
      }
      check(typeof event.text === 'string' && !event.text.includes('\0'));
      check(event.text.length <= 256 * 1024);
      const size = new TextEncoder().encode(event.text).byteLength;
      check(size <= 256 * 1024);
      return size;
    }
    case 'key': {
      fields(event, 'op', 'type', 'key', 'character');
      integer(event.type, 0, 1);
      integer(event.character, 0, 0x10ffff);
      check(event.character < 0xd800 || event.character > 0xdfff);
      check(event.character === 0 || (event.character >= 32 && event.character !== 127));
      // Printable text, navigation and editing only. No Ctrl/Alt, function keys,
      // clipboard shortcuts (including Shift+Delete) or dialog accelerators.
      integer(event.key, 0, 4096 + 1286);
      const code = event.key & 4095;
      check(code === 0 || (code >= 1024 && code <= 1031) ||
        (code >= 1280 && code <= 1284) || event.key === 1286);
      return 0;
    }
    case 'mouse':
      fields(event, 'op', 'type', 'x', 'y', 'count', 'buttons', 'modifiers');
      integer(event.type, 0, 2);
      integer(event.x, 0, MAX_TWIPS);
      integer(event.y, 0, MAX_TWIPS);
      integer(event.count, 1, 3);
      integer(event.buttons, 0, 1);
      check(event.modifiers === 0 || event.modifiers === 4096);
      return 0;
    default: check(false);
  }
}

// The IPC contract names the command, but its request is an untrusted JSON object.
// Check the complete batch before applying the first edit.
export function validateOfficeRequest(value: unknown): asserts value is OfficeRequest | DiskRequest {
  check(value && typeof value === 'object' && !Array.isArray(value));
  const request = value as OfficeRequest | DiskRequest;
  if (request.op === 'capabilities') return fields(value, 'op');
  if (request.op === 'open' || request.op === 'convert') {
    check(['docx', 'xlsx', 'pptx'].includes(request.format));
    const source = 'base64' in request ? 'base64' : 'fileId' in request ? 'fileId' : 'path';
    if (request.op === 'open') {
      fields(value, 'op', 'format', source, 'readOnly');
      check(value.readOnly === undefined || typeof value.readOnly === 'boolean');
      // Saving an edit still requires an inline snapshot.
      check(source === 'base64' || value.readOnly !== false);
    } else {
      fields(value, 'op', 'format', source, ...(source === 'base64' ? [] : ['priority']));
      check(value.priority === undefined || value.priority === 'foreground' || value.priority === 'background');
    }
    const input = value[source];
    check(typeof input === 'string' && input.length > 0);
    if (source === 'base64') check(input.length <= 4 * Math.ceil(MAX_DOCUMENT_BYTES / 3));
    else check(input.length <= (source === 'fileId' ? 256 : 32768) && !input.includes('\0'));
    return;
  }
  check('sessionId' in request && typeof request.sessionId === 'string' && request.sessionId.length <= 128);
  switch (request.op) {
    case 'close': case 'state': case 'snapshot': case 'frame':
      fields(value, 'op', 'sessionId');
      break;
    case 'render':
      fields(value, 'op', 'sessionId', 'rect', 'pixelWidth', 'pixelHeight');
      pixels(request);
      area(request.rect, 'part');
      if (request.rect.part !== undefined) integer(request.rect.part, 0, MAX_TWIPS);
      break;
    case 'viewport':
      fields(value, 'op', 'sessionId', 'viewport');
      area(request.viewport, 'pixelSize', 'twipSize');
      integer(request.viewport.pixelSize, 1, 65536);
      integer(request.viewport.twipSize, 1, 1000000);
      break;
    case 'input': {
      fields(value, 'op', 'sessionId', 'events');
      check(Array.isArray(request.events) && request.events.length > 0 && request.events.length <= 64);
      let bytes = 0;
      for (const event of request.events) {
        bytes += inputBytes(event);
        check(bytes <= 512 * 1024);
      }
      break;
    }
    case 'part':
      fields(value, 'op', 'sessionId', 'part');
      integer(request.part, 0, MAX_TWIPS);
      break;
    case 'command':
      fields(value, 'op', 'sessionId', 'command');
      check(COMMANDS.has(request.command));
      break;
    case 'presentation':
      fields(value, 'op', 'sessionId', 'control');
      playback(request.control);
      break;
    default: check(false);
  }
}

/** Check the whole batch before moving a read-only selection. */
export function requiresWritable(action: OfficeAction): boolean {
  if (action.op === 'command') return action.command !== 'SelectAll';
  if (action.op !== 'input') return action.op === 'snapshot';
  return action.events.some(event => {
    if (event.op === 'mouse') return false;
    if (event.op !== 'key' || event.character !== 0) return true;
    const code = event.key & 4095;
    return !(code >= 1024 && code <= 1031) && code !== 1281 && code !== 1282;
  });
}

export function editorInput(event: OfficeInput): EditorInput {
  if (event.op === 'paste') return { op: 'paste', text: event.text, mime: 'text/plain;charset=utf-8' };
  return event;
}
