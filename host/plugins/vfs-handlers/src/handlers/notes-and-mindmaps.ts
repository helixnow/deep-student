import type { Context } from '@deepseek-ai/cordis';
import { CommandError } from '../../../../kernel/api.ts';
import { emitDstuWatchEvent, mindmapToDstuNode, updatedEvent, type VfsDatabase } from '../../../vfs/api.ts';
import type { JsonValue } from '../../../vfs-repos/api.ts';
import * as mindmaps from '../mindmaps.ts';
import * as notes from '../notes.ts';
import { NoteDeleteHookSet } from '../hooks.ts';

export const noteCommands = [
  'vfs_create_note',
  'vfs_delete_note',
  'vfs_get_note',
  'vfs_get_note_content',
  'vfs_list_notes',
  'vfs_update_note',
] as const;

export const mindmapCommands = [
  'vfs_create_mindmap',
  'vfs_get_mindmap',
  'vfs_get_mindmap_content',
  'vfs_get_mindmap_versions',
  'vfs_restore_mindmap_version',
  'vfs_get_mindmap_version_content',
  'vfs_get_mindmap_version',
  'vfs_update_mindmap',
  'vfs_delete_mindmap',
  'vfs_list_mindmaps',
  'vfs_set_mindmap_favorite',
] as const;

function assertObjectRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CommandError(`INVALID_ARGUMENT: ${label} must be a non-null object`);
  }
  return value as Record<string, unknown>;
}

function assertRequiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CommandError(`INVALID_ARGUMENT: ${field} must be a non-empty string`);
  }
  return value;
}

export function registerNotesAndMindmapsHandlers(
  ctx: Context,
  database: VfsDatabase,
): { noteDeps: notes.NoteDeps; hooks: NoteDeleteHookSet } {
  const repos = ctx.vfsRepo;
  const conn = () => database.getConnSafe();

  const mindmapDeps: mindmaps.MindmapDeps = {
    log: ctx.logger,
    service: {
      createMindmapInFolder: (params, folder) => repos.mindmaps.createMindmapInFolder(conn(), params, folder),
      getMindmap: id => repos.mindmaps.getMindmap(conn(), id),
      getMindmapContent: id => repos.mindmaps.getMindmapContent(conn(), id),
      getVersionsPaged: (id, limit) => repos.mindmaps.getVersionsPaged(conn(), id, limit),
      restoreVersion: id => repos.mindmaps.restoreVersion(conn(), id),
      getVersionContent: id => repos.mindmaps.getVersionContent(conn(), id),
      getVersion: id => repos.mindmaps.getVersion(conn(), id),
      updateMindmap: (id, params) => repos.mindmaps.updateMindmap(conn(), id, {
        ...params,
        settings: params.settings as JsonValue | undefined,
      }),
      deleteMindmap: id => repos.mindmaps.deleteMindmap(conn(), id),
      listMindmaps: () => repos.mindmaps.listMindmaps(conn()),
      setFavorite: (id, favorite) => repos.mindmaps.setFavorite(conn(), id, favorite),
    },
  };

  ctx.commands.register<{ params: mindmaps.CreateMindMapInput }>('vfs_create_mindmap', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertObjectRecord(rec.params, 'params');
    return mindmaps.create(mindmapDeps, args.params);
  });
  ctx.commands.register<{ mindmapId: string }>('vfs_get_mindmap', ({ mindmapId }) => mindmaps.get(mindmapDeps, mindmapId));
  ctx.commands.register<{ mindmapId: string }>('vfs_get_mindmap_content', ({ mindmapId }) => mindmaps.content(mindmapDeps, mindmapId));
  ctx.commands.register<{ mindmapId: string; limit?: number | null }>('vfs_get_mindmap_versions', ({ mindmapId, limit }) =>
    mindmaps.versions(mindmapDeps, mindmapId, limit ?? null));
  ctx.commands.register<{ versionId: string }>('vfs_restore_mindmap_version', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.versionId, 'versionId');
    return mindmaps.restore(mindmapDeps, args.versionId);
  });
  ctx.commands.register<{ versionId: string }>('vfs_get_mindmap_version_content', ({ versionId }) =>
    mindmaps.versionContent(mindmapDeps, versionId));
  ctx.commands.register<{ versionId: string }>('vfs_get_mindmap_version', ({ versionId }) =>
    mindmaps.version(mindmapDeps, versionId));
  ctx.commands.register<{ mindmapId: string; params: mindmaps.UpdateMindMapInput }>('vfs_update_mindmap', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.mindmapId, 'mindmapId');
    assertObjectRecord(rec.params, 'params');
    const updated = mindmaps.update(mindmapDeps, args.mindmapId, args.params);
    if (args.params.title != null && updated.title === args.params.title) {
      const node = mindmapToDstuNode(updated);
      emitDstuWatchEvent({
        database, log: ctx.logger, emit: (name, payload) => ctx.backendEvents.emit(name, payload),
      }, updatedEvent(node.path, node));
    }
    return updated;
  });
  ctx.commands.register<{ mindmapId: string }>('vfs_delete_mindmap', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.mindmapId, 'mindmapId');
    return mindmaps.remove(mindmapDeps, args.mindmapId);
  });
  ctx.commands.register('vfs_list_mindmaps', () => mindmaps.list(mindmapDeps));
  ctx.commands.register<{ mindmapId: string; isFavorite: boolean }>('vfs_set_mindmap_favorite', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.mindmapId, 'mindmapId');
    if (typeof rec.isFavorite !== 'boolean') {
      throw new CommandError('INVALID_ARGUMENT: isFavorite must be a boolean');
    }
    return mindmaps.favorite(mindmapDeps, args.mindmapId, args.isFavorite);
  });

  const hooks = new NoteDeleteHookSet();
  ctx.provide('vfsHooks', hooks);
  const noteDeps: notes.NoteDeps = {
    conn: () => database.getConn(),
    notes: ctx.notes.repository,
    hooks,
    log: ctx.logger,
  };

  ctx.commands.register<{ params: notes.CreateNoteInput }>('vfs_create_note', (args) => {
    const rec = assertObjectRecord(args, 'args');
    const p = assertObjectRecord(rec.params, 'params');
    if (typeof p.title !== 'string' || typeof p.content !== 'string') {
      throw new CommandError('INVALID_ARGUMENT: params.title and params.content must be strings');
    }
    return notes.createNote(noteDeps, args.params);
  });
  ctx.commands.register<{ id: string; params: notes.UpdateNoteInput }>('vfs_update_note', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.id, 'id');
    const p = assertObjectRecord(rec.params, 'params');
    if (typeof p.content !== 'string') {
      throw new CommandError('INVALID_ARGUMENT: params.content must be a string');
    }
    return notes.updateNote(noteDeps, args.id, args.params);
  });
  ctx.commands.register<{ id: string }>('vfs_get_note', ({ id }) => notes.getNote(noteDeps, id));
  ctx.commands.register<{ id: string }>('vfs_get_note_content', ({ id }) => notes.getNoteContent(noteDeps, id));
  ctx.commands.register<{ params?: notes.ListNotesInput | null }>('vfs_list_notes', ({ params }) =>
    notes.listNotes(noteDeps, params ?? null));
  ctx.commands.register<{ id: string }>('vfs_delete_note', (args) => {
    const rec = assertObjectRecord(args, 'args');
    assertRequiredString(rec.id, 'id');
    return notes.deleteNote(noteDeps, args.id);
  });

  return { noteDeps, hooks };
}
