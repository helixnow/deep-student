/**
 * Shared JSON field accessors, XML 1.0 text sanitization, and v2 rich-spec detection
 * for the notes DOCX export pipeline.
 */
import type { ExternalHyperlink, Math as DocxMath, Paragraph, Table, TextRun } from 'docx';
import type { NativeOfficeWriter } from '../../../../platform/native/office/api.ts';

export interface NotesExportDocxDeps {
  /** `state.file_manager.get_image_as_base64(&src)` (restricted to the app data dir). */
  imageAsBase64(src: string): Promise<string>;
  writer(): Pick<NativeOfficeWriter, 'generateDocx'>;
  warn(message: string): void;
}

export type JsonObject = Record<string, unknown>;
export type RichChild = TextRun | DocxMath | ExternalHyperlink;
export type DocElement = Paragraph | Table;

export function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null;
}

/** serde_json `Value::get(key)` on objects only (arrays/scalars yield undefined). */
export function field(value: unknown, key: string): unknown {
  const object = asObject(value);
  return object !== null && Object.hasOwn(object, key) ? object[key] : undefined;
}

export function strField(value: unknown, key: string): string {
  const v = field(value, key);
  return typeof v === 'string' ? v : '';
}

export function boolField(value: unknown, key: string): boolean {
  return field(value, key) === true;
}

export function arrayField(value: unknown, key: string): unknown[] {
  const v = field(value, key);
  return Array.isArray(v) ? v : [];
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Strip XML 1.0 invalid characters (`0x00-0x1F`, `0x7F`, `\uFFFE`, `\uFFFF`, and lone UTF-16 surrogates)
 * from text emitted into OOXML runs/attributes so Word/WPS never rejects the `.docx` archive.
 * Tabs/CR/LF inside single-line text runs are normalized to `' '` (`0x20`).
 */
export function sanitizeXml10Text(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0xfffe || code === 0xffff || code === 0x7f) continue;
    if (code <= 0x1f) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) out += ' ';
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

export function sanitizedStrField(value: unknown, key: string): string {
  return sanitizeXml10Text(strField(value, key)).trim();
}

export function isRichV2Spec(spec: unknown): boolean {
  const root = asObject(spec);
  if (root === null) return false;
  if (root.formatVersion === 2 || root.layout === 'cornell' || root.layout === 'standard') return true;
  if (!Array.isArray(root.blocks)) return false;
  return root.blocks.some((b) => {
    const obj = asObject(b);
    return obj !== null && (
      obj.type === 'callout'
      || Array.isArray(obj.runs)
      || Array.isArray(obj.richItems)
      || Array.isArray(obj.richRows)
    );
  });
}
