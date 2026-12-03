import { describe, expect, it } from 'vitest';

import {
  builtinSkills,
  COURSE_STUDY_SKILL_ID,
  deepScholarSkill,
  STUDY_COACH_SKILL_ID,
  studyCoachSkill,
} from '../builtin';

describe('builtin skill registration', () => {
  it('includes deep-student in builtinSkills', () => {
    expect(builtinSkills.some(skill => skill.id === 'deep-student')).toBe(true);
    expect(deepScholarSkill.dependencies).toEqual(expect.arrayContaining(['knowledge-retrieval', 'vfs-memory', 'ask-user']));
  });

  it('registers on-demand course-study and study-coach skills in builtinSkills', () => {
    expect(builtinSkills.some((skill) => skill.id === COURSE_STUDY_SKILL_ID)).toBe(true);
    expect(builtinSkills.some((skill) => skill.id === STUDY_COACH_SKILL_ID)).toBe(true);
    expect(studyCoachSkill.embeddedTools ?? []).toEqual([]);
  });
});
