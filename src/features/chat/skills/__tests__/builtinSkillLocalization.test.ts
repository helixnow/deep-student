import { describe, expect, it } from 'vitest';

import enSkills from '@/locales/en-US/skills.json';
import zhSkills from '@/locales/zh-CN/skills.json';

import { builtinSkills, STUDY_COACH_CAPABILITY_PACKS, STUDY_COACH_SKILL_ID } from '../builtin';
import { builtinToolSkills } from '../builtin-tools';
import { browserToolsSkill } from '../builtin-tools/browser-tools';

const EMOJI_PATTERN = /\p{Extended_Pictographic}/u;
const LEARNER_JARGON_PATTERN =
  /\b(?:VFS|RAG|SSOT|HLC|SOTA|FSRS)\b|builtin-[a-z0-9_]+/i;

describe('builtin skill localization', () => {
  const builtinSkillIds = [
    ...new Set([
      ...builtinSkills.map((skill) => skill.id),
      ...builtinToolSkills.map((skill) => skill.id),
      browserToolsSkill.id,
    ]),
  ];

  it.each([
    ['zh-CN', zhSkills.builtinNames],
    ['en-US', enSkills.builtinNames],
  ])('provides a display name for every builtin skill in %s', (_locale, names) => {
    const missingIds = builtinSkillIds.filter(
      (skillId) => !names[skillId as keyof typeof names]?.trim(),
    );

    expect(missingIds).toEqual([]);
  });

  it('keeps builtinNames and builtinDescriptions key sets aligned across zh-CN and en-US', () => {
    expect(Object.keys(zhSkills.builtinNames).sort()).toEqual(
      Object.keys(enSkills.builtinNames).sort(),
    );
    expect(Object.keys(zhSkills.builtinDescriptions).sort()).toEqual(
      Object.keys(enSkills.builtinDescriptions).sort(),
    );
  });

  // 414abdc7 landed both halves of the generative-ui localization (name +
  // description) in zh-CN and en-US. builtinDescriptions is intentionally not
  // required for every skill (getLocalizedSkillDescription falls back to the
  // skill's own description), so pin the generative-ui entries explicitly.
  it.each([
    ['zh-CN', zhSkills],
    ['en-US', enSkills],
  ])('localizes generative-ui and study-coach workflow packs cleanly in %s', (_locale, skills) => {
    expect(skills.builtinNames['generative-ui']?.trim()).toBeTruthy();
    expect(skills.builtinDescriptions['generative-ui']?.trim()).toBeTruthy();

    for (const id of [STUDY_COACH_SKILL_ID, ...STUDY_COACH_CAPABILITY_PACKS]) {
      const name = skills.builtinNames[id as keyof typeof skills.builtinNames];
      const description =
        skills.builtinDescriptions[id as keyof typeof skills.builtinDescriptions];
      expect(name?.trim(), `missing name for ${id}`).toBeTruthy();
      expect(description?.trim(), `missing description for ${id}`).toBeTruthy();
      expect(name).not.toMatch(EMOJI_PATTERN);
      expect(description).not.toMatch(EMOJI_PATTERN);
      expect(name).not.toMatch(LEARNER_JARGON_PATTERN);
      expect(description).not.toMatch(LEARNER_JARGON_PATTERN);
    }
  });
});
