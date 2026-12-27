/** All page/sheet/slide indices are zero based. Geometry uses document twips. */
export type OfficeFormat = 'docx' | 'xlsx' | 'pptx';
export interface OfficeRect { x: number; y: number; width: number; height: number }
export interface OfficeInfo {
  documentType: 'text' | 'spreadsheet' | 'presentation';
  width: number;
  height: number;
  rectangles: string;
  parts: Array<{ index: number; name: string }>;
  part: number;
}
export type OfficeInput =
  | { op: 'key'; type: 0 | 1; key: number; character: number }
  | { op: 'mouse'; type: 0 | 1 | 2; x: number; y: number; count: number; buttons: number; modifiers: number }
  | { op: 'paste'; text: string }
  | { op: 'composition'; type: 0 | 2; text: string };
export type OfficePresentationControl =
  | { action: 'start'; pixelWidth: number; pixelHeight: number; part: number }
  | { action: 'resize'; pixelWidth: number; pixelHeight: number }
  | { action: 'goto'; part: number }
  | { action: 'pause'; paused: boolean }
  | { action: 'previous' | 'next' | 'stop' };
export interface OfficeFrame { png: string; width: number; height: number; part?: number; ended?: boolean }
export interface OfficeState {
  info: OfficeInfo;
  revision: number;
  selection: string;
  events: Array<{type: number; payload: string}>;
}
export type OfficeAction =
  | { op: 'close' | 'snapshot' | 'state' | 'frame' }
  | { op: 'render'; rect: OfficeRect & { part?: number }; pixelWidth: number; pixelHeight: number }
  | { op: 'viewport'; viewport: OfficeRect & { pixelSize: number; twipSize: number } }
  | { op: 'part'; part: number }
  | { op: 'presentation'; control: OfficePresentationControl }
  | { op: 'input'; events: OfficeInput[] }
  | { op: 'command'; command: 'Undo' | 'Redo' | 'SelectAll' | 'Bold' | 'Italic' | 'Underline' };
export type OfficeStreamSource =
  | { path: string; fileId?: never }
  | { fileId: string; path?: never };
export type OfficeStreamRequest = OfficeStreamSource & {
  op: 'convert';
  format: OfficeFormat;
  priority?: 'foreground' | 'background';
  base64?: never;
};
export interface OfficeStreamResult { pdfstreamUrl: string; pageCount: number }
export type OfficeRequest =
  | { op: 'capabilities' }
  | { op: 'open'; format: OfficeFormat; base64: string; readOnly?: boolean }
  | { op: 'convert'; format: OfficeFormat; base64: string }
  | (OfficeAction & {sessionId: string});
export interface OfficeOpened extends OfficeState {sessionId: string}
export interface OfficeSnapshot {base64: string; revision: number}
