// Public barrel for notes pure archive parsing, ZIP security, asset rewriting,
// and local-runtime archive I/O adapters.
export {
  ATTACHMENT_RATIO_FLOOR_BYTES,
  AttachmentBudget,
  crc32Of,
  DEFAULT_ATTACHMENT_LIMITS,
  entriesOf,
  inflateBounded,
  isZipSymlinkEntry,
  MAX_ATTACHMENT_COMPRESSION_RATIO,
  readArchiveJson,
  TextInflationBudget,
  type ArchiveEntry,
  type AttachmentLimits,
} from './zip-security.ts';

export {
  buildExportReadme,
  buildMarkdownPath,
  deriveArchiveEntryFolderPath,
  EXPORTABLE_VFS_IMAGE_EXT_BY_MIME,
  EXPORTABLE_VFS_IMAGE_EXTS,
  inferWhitelistedVfsImageExt,
  isImportableMarkdownEntry,
  isIncomingNotNewer,
  isSkippedArchiveSystemEntry,
  MAX_VFS_EXPORT_IMAGE_BYTES,
  parseMarkdownExport,
  parseUtcEpochNanos,
  plainMarkdown,
  renderMarkdownNote,
  resolveImportedMarkdownTitleAndBody,
  type ParsedMarkdown,
} from './markdown-archive.ts';

export {
  buildExternalAssetIndex,
  collectArchiveReferencedAssets,
  computeMarkdownCodeSpans,
  EXTERNAL_ASSET_EXTENSIONS,
  extractMarkdownFolderHints,
  hasExternalAssetExtension,
  normalizeArchiveRelativeTarget,
  planDocumentArchiveAssets,
  planUnifiedZipAssets,
  resolveObsidianOrRelativeAsset,
  rewriteExternalMarkdownAssets,
  rewriteNonCodeSegments,
  sanitizeAssetPathSegment,
  shouldReportProgress,
  validateDocumentArchivePayload,
  type ExternalAssetIndex,
  type PlannedZipAsset,
} from './asset-rewrite.ts';

export {
  buildFolderPathsFlat,
  extractLegacyPreferenceFolderHints,
  mergeFolderPref,
  parsePreferenceFolders,
  remapPreferenceIds,
  type FolderEntry,
} from './folder-preferences.ts';

export {
  canonicalizeVfsBlobsRoot,
  cleanupRolledBackImportFiles,
  fileExistsOnDisk,
  openImportZip,
  readExportAttachmentBytes,
  resolveExportOutputPath,
  resolveVfsBlobOnDisk,
  verifyExportAttachmentsExist,
  writeEntryToDisk,
  writeExportZipFile,
} from './archive-io.ts';
