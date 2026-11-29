import { describe, expect, it } from 'vitest';
import {
  CommandError,
  isAppErrorValue,
  validateCommandArgs,
  assertBoolean,
  assertNonEmptyString,
  assertPlainObject,
  assertString,
  assertStringList,
} from '../api.ts';

describe('validateCommandArgs runtime write-command guard', () => {
  it('rejects null, primitive, and array top-level payloads with Validation AppError', () => {
    for (const bad of [null, undefined, 'str', 123, []]) {
      let caught: unknown;
      try {
        validateCommandArgs('save_setting', bad, (a) => a);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CommandError);
      const val = (caught as CommandError).value;
      expect(isAppErrorValue(val)).toBe(true);
      if (isAppErrorValue(val)) {
        expect(val.error_type).toBe('Validation');
        expect(val.message).toContain('INVALID_ARGUMENT');
      }
    }
  });

  it('validates nested objects, strings, booleans, and string arrays via callback mode', () => {
    const parsed = validateCommandArgs(
      'notes_create',
      {
        note: { title: '高等数学', content_md: '# 极限' },
        favorite: true,
        tags: ['calculus', 'chapter-1'],
      },
      (args) => {
        const note = assertPlainObject('notes_create', args.note, 'note');
        return {
          title: assertNonEmptyString('notes_create', note.title, 'note.title'),
          content: assertString('notes_create', note.content_md, 'note.content_md'),
          favorite: assertBoolean('notes_create', args.favorite, 'favorite'),
          tags: assertStringList('notes_create', args.tags, 'tags', { nonEmpty: true }),
        };
      },
    );

    expect(parsed).toEqual({
      title: '高等数学',
      content: '# 极限',
      favorite: true,
      tags: ['calculus', 'chapter-1'],
    });

    expect(() =>
      validateCommandArgs('notes_create', { note: { title: '   ', content_md: '' } }, (args) => {
        const note = assertPlainObject('notes_create', args.note, 'note');
        return assertNonEmptyString('notes_create', note.title, 'note.title');
      }),
    ).toThrow(/INVALID_ARGUMENT/);
  });

  it('validates declarative schema specs including optional/nullable fields and integer bounds', () => {
    const ok = validateCommandArgs<{
      dimension: number;
      modality: string;
      folderId?: string | null;
      itemIds: string[];
    }>('vfs_create_dimension', {
      dimension: 1536,
      modality: 'text',
      folderId: null,
      itemIds: ['a', 'b'],
    }, {
      dimension: { type: 'integer', min: 1 },
      modality: { type: 'nonEmptyString' },
      folderId: { type: 'string', optional: true, nullable: true },
      itemIds: { type: 'string[]' },
    });

    expect(ok.dimension).toBe(1536);
    expect(() =>
      validateCommandArgs('vfs_create_dimension', { dimension: 'bad', modality: 'text' }, {
        dimension: { type: 'integer' },
        modality: { type: 'string' },
      }),
    ).toThrow(/INVALID_ARGUMENT/);
  });
});
