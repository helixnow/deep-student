/** One window-scoped desktop operation. The executable is selected by Electron at launch. */
export type NativeRequest =
  | { op: 'windows' | 'status' }
  | { op: 'request'; permission: 'accessibility' | 'screenRecording' }
  | { op: 'observe' | 'preview'; target: string }
  | { op: 'act'; target: string; animate: boolean; action: Record<string, unknown> };
export type NativeClient = <T>(request: NativeRequest, signal?: AbortSignal) => Promise<T>;

export type { NativeTokenizer, TokenEncoding } from './tokenizer/api.ts';
export type { NativeCompression } from './compression/api.ts';
export type { NativeProtobuf, SubtitleTrack } from './protobuf/api.ts';
export type { NativePdfium, PdfiumDocument, PdfiumPage } from './pdfium/api.ts';
export type { NativeFsrs, FsrsItem, MemoryState, FsrsNextStates } from './fsrs/api.ts';
export type { NativeStarlark, StarlarkLimits, StarlarkJson } from './starlark/api.ts';
export { StarlarkToolFailure } from './starlark/api.ts';
export type { NativeRegex, NativeRegexPattern, RegexMatch, RegexCaptures, RegexGroup } from './regex/api.ts';
export { NativeRegexCompileError } from './regex/api.ts';
export type { NativeOffice, NativeOfficeText, NativeOfficeWriter, OfficeFormat, XlsxSpec, XlsxTable, XlsxMetadata } from './office/api.ts';
export type { NativeAudio, AudioResampler, AudioProbe, AudioDecodeReport } from './audio/api.ts';
export { AudioDecodeError } from './audio/api.ts';
export type { NativeImage, RgbaImage, ImagePixelRect, ImageFilter, ImageEncodeOptions } from './image/api.ts';
export { ImageOperationError } from './image/api.ts';
export type { NativeHeic } from './heic/api.ts';
export type { NativeSandbox, SandboxLaunch, SandboxedProcess } from './sandbox/api.ts';
export type { NativeWindowsFiles, WindowsFileInformation, WindowsRegularFile } from './windows/api.ts';
export type {
  NativeWindowsSandbox, WindowsAppContainerLaunch, AppContainerProfile, WindowsFullAccessLaunch, WindowsAclMutexGuard,
} from './windows/sandbox-api.ts';
export type { NativeArgon2 } from './argon2/api.ts';
export type { MindmapXmlParser, MindmapXmlNode } from './xml/api.ts';
export type { NativeSqliteBusy, SqliteBusyConnection, SqliteBusyHandler } from './sqlite-busy/api.ts';
