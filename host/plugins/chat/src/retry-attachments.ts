/** Attachment-only questions have no text fallback. Verify the actual input
 * before a retry can remove a reply, its partial blocks or the following turns. */
import type { SendContextRef } from '../../../../contracts/ipc/generated/_shared.ts';
import type { VfsContextRefData } from '../../agent-workspace/api.ts';
import { sameFileBinding } from '../../agent-workspace/portable.ts';
import { sniffImageMime } from '../../../platform/native/image/chat-payload.ts';
import { decodeBase64Standard, decodeUtf8Strict, rustTrim } from '../../../platform/util/portable.ts';
import { fileSource, liveAttachment, matchesAttachmentRef } from './live-attachment.ts';
import type { ChatMessage, ContextRef } from '../api.ts';
import { emptyRetryQuestion } from '../repository/variant-retry.ts';
import { contextRefToSendRef } from './context-snapshot.ts';
import { decodeVfsContextRefData, filterPathMapForSendRefs, resolveSnapshotGroups, restoreStagedPaths,
  type ContextRefRestoreDeps } from './context-restore.ts';
import { ChatV2Error } from './error.ts';

export interface RetryAttachmentDeps extends ContextRefRestoreDeps {
  readonly storedTextOnly: boolean;
  extractDocument(name: string, base64: string): Promise<string> | undefined;
}

/** The history loader replays ready inline data itself. Validate it here but
 * never make a VFS ref for it or inject a second copy into the question. */
async function hasInlineInput(deps: RetryAttachmentDeps, message: ChatMessage, multimodal: boolean): Promise<boolean> {
  for (const file of message.attachments ?? []) {
    if (file.status !== 'ready' || !file.previewUrl?.startsWith('data:')) continue;
    const [header, data, extra] = file.previewUrl.split(',');
    if (!data || extra != null || !header?.endsWith(';base64') || header.split(';')[0] !== 'data:' + file.mimeType) continue;
    try {
      const { bytes } = decodeBase64Standard(data);
      if (!bytes?.length) continue;
      if (file.type === 'image') {
        if (multimodal && sniffImageMime(bytes) === file.mimeType) return true;
      } else if (file.type === 'document') {
        const text = file.mimeType.startsWith('text/') || ['application/json', 'application/xml', 'application/javascript'].includes(file.mimeType)
          ? decodeUtf8Strict(bytes) : await deps.extractDocument(file.name, data);
        if (text && rustTrim(text)) return true;
      }
    } catch {
      // A corrupt preview is not an input. Try the next original attachment.
      continue;
    }
  }
  return false;
}

type Block = SendContextRef['formattedBlocks'][number];

export function retryImage(base64: string): Block[] {
  const { bytes } = decodeBase64Standard(base64);
  const mediaType = bytes && sniffImageMime(bytes);
  return mediaType ? [{ type: 'image', mediaType, base64 }] : [];
}

/** L05 also emits standalone instructions, PDF page labels and failure
 * notices. They cannot replace the content of a missing resource. */
function hasPayload(block: Block, hasBookText: boolean): boolean {
  if (block.type === 'image') return true;
  const text = rustTrim(block.text);
  const element = /^<([a-z_]+)(?: [^>]*)?>([\s\S]*)<\/\1>$/.exec(text);
  if (!element || !rustTrim(element[2]!)) return false;
  if (element[1] === 'textbook') return hasBookText;
  return !['system_note', 'pdf_meta', 'pdf_page'].includes(element[1]!);
}

function isLegacyContent(data: string): boolean {
  // A malformed refs container is not an old inline note.
  try { return !Object.hasOwn(JSON.parse(data) ?? {}, 'refs'); }
  catch { return true; }
}

export async function prepareRetryAttachments(deps: RetryAttachmentDeps, message: ChatMessage,
  multimodal: boolean, mode: 'variant' | 'wholeMessage') {
  const refs: SendContextRef[] = [];
  const checks: (() => boolean)[] = [];
  const pending: { ref: ContextRef; data: VfsContextRefData | null; text: string; hasBookText: boolean;
    current(): boolean }[] = [];
  const snapshot = message._meta?.contextSnapshot;
  const paths = mode === 'wholeMessage' && snapshot?.pathMap ? { ...snapshot.pathMap } : null;
  for (const ref of snapshot?.userRefs ?? []) {
    if (!ref?.resourceId || typeof ref.hash !== 'string' || !ref.typeId) continue;
    const conn = deps.getConnection();
    const read = () => {
      const resource = deps.resources.getLiveResource
        ? deps.resources.getLiveResource(conn, ref.resourceId)
        : deps.resources.getByHash(conn, ref.hash) ?? deps.resources.getResource(conn, ref.resourceId);
      return resource && (resource.id == null || resource.id === ref.resourceId)
        && (!ref.hash || resource.hash == null || resource.hash === ref.hash) ? resource.data : null;
    };
    const data = read();
    if (!data || !rustTrim(data)) continue;
    const parsed = decodeVfsContextRefData(data);
    let hasBookText = false;
    if (parsed) {
      const sources = parsed.refs.filter(source => {
        if (!source.sourceId || (source.type === 'retrieval' && !rustTrim(source.snippet ?? ''))) return false;
        if (!deps.attachments || (!fileSource(source) && !(deps.storedTextOnly && source.type === 'exam'))) return true;
        const current = liveAttachment(conn, deps.attachments, deps.resources, source.sourceId);
        if (!current || !matchesAttachmentRef(source, current)) return false;
        const { file, binding } = current;
        const hasText = !!rustTrim(file.extractedText ?? '');
        if (deps.storedTextOnly && source.type !== 'image' && !hasText) return false;
        if (source.type === 'textbook' && hasText) hasBookText = true;
        checks.push(() => {
          const latest = liveAttachment(conn, deps.attachments!, deps.resources, source.sourceId);
          if (!latest || !sameFileBinding(binding, latest.binding)) return false;
          const now = latest.file;
          return now.id === file.id && now.contentHash === file.contentHash && now.updatedAt === file.updatedAt
            && now.resourceId === file.resourceId && now.blobHash === file.blobHash && now.extractedText === file.extractedText;
        });
        return true;
      });
      if (!sources.length) continue;
      if (ref.injectModes) for (const source of sources) source.injectModes = structuredClone(ref.injectModes);
      parsed.refs = sources;
    } else if (!['note', 'translation', 'essay'].includes(ref.typeId) || !isLegacyContent(data)) continue;
    pending.push({ ref, data: parsed, text: data, hasBookText, current: () => read() === data });
  }
  const groups = pending.flatMap(entry => entry.data ?? []);
  const resolved = await resolveSnapshotGroups(deps, groups, multimodal,
    data => deps.resolveContextRefDataToBlocks(data, multimodal), members => members.flat());
  for (const { ref, data, text, hasBookText, current } of pending) {
    let blocks: Block[];
    if (data) {
      blocks = resolved.get(data)!.flatMap(block => block.type === 'image' ? retryImage(block.base64) : [block]);
      if (!blocks.some(block => hasPayload(block, hasBookText))) continue;
    } else {
      // Direct-content snapshots predate VfsContextRefData.
      blocks = [{ type: 'text', text }];
    }
    if (paths) restoreStagedPaths(deps, deps.getConnection(), ref.resourceId, data, paths);
    checks.push(current);
    refs.push(contextRefToSendRef(ref, blocks));
  }
  if (!refs.length && !await hasInlineInput(deps, message, multimodal)) throw emptyRetryQuestion(mode);
  return {
    refs, pathMap: filterPathMapForSendRefs(paths, refs),
    verify() {
      try { if (checks.every(check => check())) return; }
      catch { throw new ChatV2Error('Validation', 'Could not verify the original attachments. Reopen the conversation and retry.'); }
      throw emptyRetryQuestion(mode);
    },
  };
}
