import { describe, expect, it } from 'vitest';
import {
  browserToolsSkill,
  builtinToolSkills,
} from '../../../skills/builtin-tools';
import {
  CURRENT_BUILTIN_SKILL_IDS,
  CURRENT_BUILTIN_TOOL_NAMES,
} from '../restoreActions';

describe('restoreActions builtin tool & skill catalog parity', () => {
  it('keeps CURRENT_BUILTIN_TOOL_NAMES in exact sync with builtinToolSkills + browserToolsSkill', () => {
    const expectedTools = [
      'load_skills',
      ...new Set(
        [...builtinToolSkills, browserToolsSkill].flatMap((skill) =>
          (skill.embeddedTools ?? []).map((tool) =>
            tool.name.replace(/^builtin[-:]/, '').replace(/^mcp_/, ''),
          ),
        ),
      ),
    ].sort();
    expect([...CURRENT_BUILTIN_TOOL_NAMES].sort()).toEqual(expectedTools);
  });

  it('keeps CURRENT_BUILTIN_SKILL_IDS in exact sync with builtinToolSkills + browserToolsSkill', () => {
    const expectedSkillIds = [
      ...new Set([...builtinToolSkills.map((skill) => skill.id), browserToolsSkill.id]),
    ].sort();
    expect([...CURRENT_BUILTIN_SKILL_IDS].sort()).toEqual(expectedSkillIds);
  });
});
