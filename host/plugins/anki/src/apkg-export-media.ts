/** Resolve card attachments before serializing notes, so the manifest and
 * every reference use the same name even across different source folders. */
import type { AnkiCard } from '../../../../contracts/ipc/generated/_shared.ts';
import { fromBase64 } from '../../../platform/crypto/encoding.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { equalBytes } from './bytes.ts';
import { MAX_EXPORT_MEDIA_FILE_BYTES } from './apkg-export-constants.ts';
import { fileNameOf, normalizeCardsForExport } from './apkg-export-model.ts';
import { extractMediaFilenames, replaceApkgMedia } from './apkg-import-media.ts';
import { distinctAnkiMediaName, ioErrorText, resolveSyncedAnkiMedia } from './files.ts';
import { parseOcclusionField, validateSpec, type OcclusionSpec } from './image-occlusion.ts';
import { ankiLocalRuntime } from './local-runtime.ts';
import type { AnkiLogger } from './logger.ts';

export interface CollectedMedia {
  entries: Array<{ name: string; data: Uint8Array }>;
  missing: string[];
  warnings: string[];
}

export type VfsImageResolver = (fileId: string) => { path: string; extension: string } | undefined;
export type ExportOcclusion = OcclusionSpec & { mode: 'hide-one' | 'hide-all'; target?: number };

export function collectMediaEntries(
  cards: readonly AnkiCard[],
  logger?: Pick<AnkiLogger, 'warn'>,
  mediaRoot?: string,
  resolveVfsImage?: VfsImageResolver,
  bind?: (card: AnkiCard, names: ReadonlyMap<string, string>) => void,
): CollectedMedia {
  const entries: CollectedMedia['entries'] = [];
  const missing: string[] = [];
  const warnings: string[] = [];
  const byName = new Map<string, { source: string; data: Uint8Array }>();
  const bySource = new Map<string, string>();
  const warn = (message: string) => {
    logger?.warn(message);
    warnings.push(message);
  };

  function add(reference: string, ambiguous: boolean): string | undefined {
    const known = bySource.get(reference);
    if (known) return known;
    let imagePath = reference;
    let fileName: string | null;
    let data: Uint8Array;
    const inline = /^data:image\/(png|jpeg|gif|webp|avif|bmp);base64,/i.exec(reference);
    const vfs = /^vfs:\/\/([^/\\?#]+)$/i.exec(reference);
    try {
      if (inline) {
        // Offline image occlusion can save an inline raster instead of a VFS id.
        if (reference.length > MAX_EXPORT_MEDIA_FILE_BYTES * 4 / 3 + 64) throw new Error('图片过大');
        data = fromBase64(reference.slice(inline[0].length));
        if (!data.length || data.length > MAX_EXPORT_MEDIA_FILE_BYTES) throw new Error('图片大小无效');
        fileName = `ds-${sha256HexSync(data)}.${inline[1]!.toLowerCase()}`;
      } else {
        if (/^data:/i.test(reference)) throw new Error('不支持的内嵌媒体');
        const asset = vfs && resolveVfsImage?.(vfs[1]!);
        if (vfs && !asset) throw new Error('图片资源不可用');
        imagePath = asset ? asset.path : mediaRoot ? resolveSyncedAnkiMedia(mediaRoot, reference) : reference;
        fileName = fileNameOf(imagePath);
        if (!fileName) {
          logger?.warn(`媒体路径无有效文件名，跳过: ${imagePath}`);
          missing.push(imagePath);
          return;
        }
        const stat = ankiLocalRuntime().stat(imagePath);
        if (stat.size > MAX_EXPORT_MEDIA_FILE_BYTES) {
          warn(`媒体文件超过 ${MAX_EXPORT_MEDIA_FILE_BYTES} 字节导出上限，已跳过: ${imagePath} (${stat.size} 字节)`);
          missing.push(imagePath);
          return;
        }
        if (stat.kind !== 'file') throw new Error('不是常规文件');
        data = ankiLocalRuntime().readBytes(imagePath);
        if (data.length !== stat.size) throw new Error('读取期间媒体文件大小发生变化');
        if (asset) fileName = `ds-${sha256HexSync(data)}${asset.extension}`;
      }
    } catch (error) {
      const displayName = /^data:/i.test(reference) ? '内嵌媒体' : vfs ? reference : imagePath;
      logger?.warn(`读取媒体文件失败，跳过并继续导出 ${displayName}: ${ioErrorText(error)}`);
      missing.push(displayName);
      return;
    }

    const first = byName.get(fileName);
    if (first && !equalBytes(first.data, data)) {
      if (ambiguous) {
        warn(`媒体同名冲突：同一卡片未指定路径（${fileName}），仅导出首个来源`);
        missing.push(reference);
        return;
      }
      const distinct = distinctAnkiMediaName(fileName, sha256HexSync(data));
      const existing = byName.get(distinct);
      if (existing && !equalBytes(existing.data, data)) throw new Error(`导出媒体名称冲突: ${fileName}`);
      warn(`已为同名媒体分配独立文件名：${fileName} → ${distinct}`);
      fileName = distinct;
    } else if (first && first.source !== imagePath && !inline && !vfs) {
      warn(`媒体同名冲突：${first.source} 与 ${imagePath} 文件名相同（${fileName}），仅导出首个来源，后者被跳过`);
    }
    if (!byName.has(fileName)) {
      byName.set(fileName, { source: imagePath, data });
      entries.push({ name: fileName, data });
    }
    bySource.set(reference, fileName);
    return fileName;
  }

  for (const card of cards) {
    const names = new Map<string, string>();
    const bound = new Set<string>();
    for (const reference of card.images) {
      const base = fileNameOf(reference);
      const ambiguous = !!base && bound.has(base) && ![card.front, card.back, card.text ?? '', ...Object.values(card.extra_fields)]
        .some(field => extractMediaFilenames(field).includes(reference));
      const name = add(reference, ambiguous);
      if (name) {
        names.set(reference, name);
        if (base) bound.add(base);
      }
    }
    if (names.size) bind?.(card, names);
  }
  return { entries, missing, warnings };
}

/** Operates only on the exporter's private card copies. Never write a local
 * path, VFS id or an inline data URL into the occlusion metadata. */
export function prepareExportMedia(
  cards: AnkiCard[],
  runtime: { logger: Pick<AnkiLogger, 'warn'>; mediaRoot?: string; resolveVfsImage?: VfsImageResolver },
) {
  const occlusions = new Map<AnkiCard, ExportOcclusion>();
  for (const card of cards) {
    const ref = parseOcclusionField(card.extra_fields)?.imageRef.trim();
    if (ref && !ref.startsWith('vlm://') && !card.images.includes(ref)) card.images.push(ref);
  }
  const media = collectMediaEntries(cards, runtime.logger, runtime.mediaRoot, runtime.resolveVfsImage, (card, names) => {
    const aliases = new Map<string, string>();
    for (const [reference, name] of names) {
      const base = fileNameOf(reference);
      if (base && !aliases.has(base)) aliases.set(base, name);
    }
    for (const [key, name] of aliases) {
      if (key === name) aliases.delete(key);
    }
    const rewrite = (text: string) => replaceApkgMedia(text, aliases, names);
    card.front = rewrite(card.front);
    card.back = rewrite(card.back);
    if (card.text !== null) card.text = rewrite(card.text);
    for (const [key, value] of Object.entries(card.extra_fields)) {
      if (!key.startsWith('_')) card.extra_fields[key] = rewrite(value);
    }
    const spec = parseOcclusionField(card.extra_fields);
    if (!spec) return;
    const imageRef = names.get(spec.imageRef.trim());
    if (!imageRef) return;
    const validated = validateSpec({ ...spec, imageRef });
    if (!validated.ok) return;
    card.extra_fields._occlusion = JSON.stringify(validated.value);
    const target = Number(card.extra_fields._occlusion_target);
    occlusions.set(card, {
      ...validated.value,
      mode: card.extra_fields._occlusion_mode === 'hide-all' ? 'hide-all' : 'hide-one',
      ...(validated.value.boxes.some(box => box.clozeIndex === target) ? { target } : {}),
    });
  });
  normalizeCardsForExport(cards);
  return { media, occlusions };
}
