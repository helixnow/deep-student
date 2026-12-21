import YAML from 'yaml';
import { getErrorDetails } from '@/utils/errorUtils';
import {
  applyCustomizationToSkill, createSkill, getBuiltinSkillCustomization, getBuiltinSkills,
  parseSkillFile, readSkillFile, reloadSkills, saveBuiltinSkillCustomization,
  serializeSkillToMarkdown, skillRegistry, updateSkill,
} from '@/features/chat/skills';
import type { SkillDefinition } from '@/features/chat/skills/types';
import { sourceToolIndex, type SkillToolDraft } from './skillToolDraft';
import { initialFields, serializeFormData, type SkillFormData } from './skillEditorDraft';

type FileWrite = { id: string; path: string; content: string; original?: string };
export type PendingSkillWrite = FileWrite | { id: string; builtin: SkillFormData };

// Multiple workbench windows share this registry. Lock only the ID being
// written, from the first read through verification and trust, including delete.
export const skillWritesInProgress = new Set<string>();

function sameFile(a: string, b: string) {
  return a.replaceAll('\\', '/') === b.replaceAll('\\', '/');
}

function sameRevision(a: SkillDefinition, b: SkillDefinition) {
  return sameFile(a.sourcePath, b.sourcePath)
    && serializeSkillToMarkdown(a, a.content) === serializeSkillToMarkdown(b, b.content);
}

export async function readCurrentSkill(skill: SkillDefinition, pending: PendingSkillWrite | null, conflict: Error) {
  const file = await readSkillFile(skill.sourcePath);
  if (!sameFile(file.path, skill.sourcePath)) throw conflict;
  if (pending && 'path' in pending && pending.id === skill.id) {
    if (file.content !== pending.content) throw conflict;
  } else {
    const parsed = parseSkillFile(file.content, file.path, skill.id, skill.location);
    if (!parsed.skill || !sameRevision(parsed.skill, skill)) throw conflict;
  }
  return file.content;
}

// Only change fields owned by the editor. Rebuilding the whole header from the
// parsed model loses nested extensions in requires, artifact and tool schemas.
function editMarkdown(source: string, skill: SkillDefinition, data: SkillFormData, conflict: Error) {
  const header = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(source.trimStart());
  if (!header) throw conflict;
  const before = initialFields(skill);
  if (serializeFormData({ ...data, content: before.content }) === serializeFormData(before)) {
    return `${header[0]}\n\n${data.content}`;
  }
  const doc = YAML.parseDocument(header[1]);
  for (const key of ['name', 'description', 'version', 'author', 'priority', 'dependencies'] as const) {
    if (JSON.stringify(before[key]) === JSON.stringify(data[key])) continue;
    const value = data[key];
    if (value === '' || (Array.isArray(value) && !value.length)) doc.delete(key);
    else doc.set(key, value);
  }
  if (before.disableAutoInvoke !== data.disableAutoInvoke) {
    doc.delete('disable-model-invocation');
    doc.delete('disableModelInvocation');
    doc.set('disableAutoInvoke', data.disableAutoInvoke);
  }
  if (before.skillType !== data.skillType) {
    doc.delete('skillType');
    doc.set('skill-type', data.skillType);
  }
  if (JSON.stringify(before.relatedSkills) !== JSON.stringify(data.relatedSkills)) {
    doc.delete('relatedSkills');
    doc.set('related-skills', data.relatedSkills);
  }
  if (JSON.stringify(before.embeddedTools) !== JSON.stringify(data.embeddedTools)) {
    const raw = doc.toJS();
    const original = raw['embedded-tools'] ?? raw.embeddedTools ?? [];
    // Never drop a row the parser skipped or attach its fields to another tool.
    if (!Array.isArray(original) || original.length !== before.embeddedTools?.length) throw conflict;
    const tools = data.embeddedTools?.map((tool: SkillToolDraft) => {
      const index = tool[sourceToolIndex];
      const prior = index === undefined ? undefined : original[index];
      return { ...prior, ...tool, inputSchema: { ...prior?.inputSchema, ...tool.inputSchema } };
    });
    doc.delete('embedded-tools');
    if (tools?.length) doc.set('embeddedTools', doc.createNode(tools));
    else doc.delete('embeddedTools');
  }
  return `---\n${doc.toString().trimEnd()}\n---\n\n${data.content}`;
}

interface SaveOptions {
  skill: SkillDefinition | null;
  data: SkillFormData;
  pending: { current: PendingSkillWrite | null };
  basePath: string;
  conflict: Error;
  missing: Error;
}

export async function persistSkill({ skill, data, pending, basePath, conflict, missing }: SaveOptions) {
  const { id, ...fields } = data;
  const prior = pending.current?.id === id ? pending.current : null;
  const registered = skillRegistry.get(id);
  const previousPath = skill?.sourcePath ?? (prior && 'path' in prior ? prior.path : undefined);
  if (skill && skill.id !== id) throw conflict;
  if (registered && previousPath && !sameFile(registered.sourcePath, previousPath)) throw conflict;

  if (skill?.isBuiltin) {
    const defaults = getBuiltinSkills().find((item) => item.id === id);
    if (!defaults) throw conflict;
    const previous = await getBuiltinSkillCustomization(id);
    const current = applyCustomizationToSkill(defaults, previous);
    const expected = prior && 'builtin' in prior ? prior.builtin : initialFields(skill);
    if (Boolean(previous) !== Boolean(prior || skill.isCustomized)
      || serializeFormData(initialFields(current)) !== serializeFormData(expected)) throw conflict;
    await saveBuiltinSkillCustomization(id, { ...previous, ...fields });
    pending.current = { id, builtin: data };
    await reloadSkills();
    const loaded = skillRegistry.get(id);
    if (!loaded?.isBuiltin || !loaded.isCustomized) throw missing;
    if (!sameFile(skill.sourcePath, loaded.sourcePath)
      || serializeFormData(initialFields(loaded)) !== serializeFormData(data)) throw conflict;
    return loaded;
  }

  const retry = prior && 'path' in prior ? prior : null;
  let original = retry?.original;
  let content: string;
  if (skill) {
    const current = await readCurrentSkill(skill, prior, conflict);
    original ??= current;
    content = editMarkdown(original, skill, data, conflict);
  } else {
    content = serializeSkillToMarkdown({
      ...fields, version: data.version || undefined, author: data.author || undefined,
    }, data.content);
    if (retry) {
      const file = await readSkillFile(retry.path);
      if (!sameFile(file.path, retry.path) || file.content !== retry.content) throw conflict;
    }
  }

  // Validate before touching a healthy file, including parser size limits and
  // tools which would otherwise be silently discarded by a permissive parser.
  const parsed = parseSkillFile(content, previousPath ?? '', id, skill?.location ?? 'global');
  if (!parsed.skill) throw new Error(parsed.error);
  if (serializeFormData(initialFields(parsed.skill)) !== serializeFormData(data)) throw conflict;
  let path = previousPath;
  if (!path) {
    path = (await createSkill({ basePath, skillId: id, content })).path;
  } else if (retry?.content !== content) {
    try {
      // A retry edits the original YAML, but the disk now holds the last write.
      await updateSkill({ path, content, expectedContent: retry?.content ?? original });
    } catch (error) {
      if (getErrorDetails(error).code === 'SKILL_FILE_CHANGED') throw conflict;
      throw error;
    }
  }
  pending.current = { id, path, content, original };
  await reloadSkills();
  const loaded = skillRegistry.get(id);
  if (!loaded) throw missing;
  const expected = { ...parsed.skill, sourcePath: path };
  if (!sameRevision(loaded, expected)) throw conflict;
  const written = await readSkillFile(path);
  const verified = skillRegistry.get(id);
  if (!sameFile(written.path, path) || written.content !== content || !verified
    || (verified !== loaded && !sameRevision(verified, expected))) throw conflict;
  return verified;
}
