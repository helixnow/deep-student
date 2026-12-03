import { afterEach, describe, expect, it } from 'vitest';

import enSkills from '@/locales/en-US/skills.json';
import zhSkills from '@/locales/zh-CN/skills.json';
import { classifySkillAudience } from '@/features/skills-management/skillCategories';

import {
  builtinSkills,
  STUDY_COACH_CAPABILITY_PACKS,
  STUDY_COACH_SKILL_ID,
  studyCoachSkill,
} from '../builtin';
import * as builtinToolModules from '../builtin-tools';
import { browserToolsSkill, builtinToolSkills } from '../builtin-tools';
import {
  clearSessionAvailableSkillsSnapshot,
  clearSessionSkills,
  DEFAULT_PROGRESSIVE_DISCLOSURE_CONFIG,
  generateAvailableSkillsPrompt,
  getLoadedSkills,
  handleLoadSkillsToolCall,
  preloadAutoLoadSkillsForSession,
} from '../progressiveDisclosure';
import { skillRegistry } from '../registry';
import { validateSkillMetadata } from '../types';

const EMOJI_PATTERN = /\p{Extended_Pictographic}/u;
const ENGINEERING_JARGON_PATTERN =
  /\b(?:VFS|RAG|SSOT|HLC|SOTA|FSRS|OCC|CDP|MCP)\b|builtin-[a-z0-9_]+/i;

describe('study-coach builtin skill', () => {
  const SESSION_ID = 'study-coach-test-session';

  afterEach(() => {
    skillRegistry.unregister(STUDY_COACH_SKILL_ID);
    clearSessionSkills(SESSION_ID);
    clearSessionAvailableSkillsSnapshot(SESSION_ID);
  });

  it('is registered as a valid on-demand composite skill with zero embedded tools', () => {
    expect(STUDY_COACH_SKILL_ID).toBe('study-coach');
    expect(builtinSkills.some((skill) => skill.id === STUDY_COACH_SKILL_ID)).toBe(true);
    expect(studyCoachSkill.location).toBe('builtin');
    expect(studyCoachSkill.isBuiltin).toBe(true);
    expect(studyCoachSkill.skillType).toBe('composite');
    expect(studyCoachSkill.disableAutoInvoke).toBe(false);
    expect(studyCoachSkill.embeddedTools ?? []).toEqual([]);
    expect(studyCoachSkill.dependencies ?? []).toEqual([]);

    const validation = validateSkillMetadata(studyCoachSkill);
    expect(validation).toEqual({
      valid: true,
      errors: [],
      warnings: [],
    });

    expect(classifySkillAudience(studyCoachSkill)).toBe('learning');
  });

  it('stays out of the builtin tool-group schema set and never bloats Turn-1 system prefixes', () => {
    const toolSkillIds = Object.values(builtinToolModules)
      .filter(
        (value): value is { id: string } =>
          typeof value === 'object' &&
          value !== null &&
          typeof (value as { id?: unknown }).id === 'string',
      )
      .map((value) => value.id);

    expect(toolSkillIds).not.toContain(STUDY_COACH_SKILL_ID);
    expect(DEFAULT_PROGRESSIVE_DISCLOSURE_CONFIG.autoLoadSkills).not.toContain(
      STUDY_COACH_SKILL_ID,
    );

    skillRegistry.register(studyCoachSkill);
    expect(preloadAutoLoadSkillsForSession(SESSION_ID)).toEqual([]);

    const catalogBefore = generateAvailableSkillsPrompt();
    expect(catalogBefore).toContain('id="study-coach" tools="0"');
    expect(catalogBefore).toContain(studyCoachSkill.description);
    expect(catalogBefore).not.toContain('# 学习教练与使用向导');
    expect(catalogBefore).not.toContain('daily_sprint_get');

    const loadReceipt = JSON.parse(
      handleLoadSkillsToolCall(SESSION_ID, { skills: [STUDY_COACH_SKILL_ID] }),
    ) as {
      result: {
        status: string;
        loaded_skill_ids: string[];
        loaded_tool_names: string[];
      };
    };

    expect(loadReceipt.result).toMatchObject({
      status: 'success',
      loaded_skill_ids: [STUDY_COACH_SKILL_ID],
      loaded_tool_names: [],
    });
    expect(getLoadedSkills(SESSION_ID).map((item) => item.id)).toEqual([STUDY_COACH_SKILL_ID]);
    expect(generateAvailableSkillsPrompt()).toBe(catalogBefore);
  });

  it('references only real registered capability packs and covers all core onboarding workflows', () => {
    const knownIds = new Set<string>([
      ...builtinSkills.map((skill) => skill.id),
      ...builtinToolSkills.map((skill) => skill.id),
      browserToolsSkill.id,
    ]);

    expect(STUDY_COACH_CAPABILITY_PACKS).toEqual([
      'dstu-tools',
      'session-manager',
      'textbook-pdf-tools',
      'mindmap-tools',
      'review-planning',
      'course-study',
      'canvas-note',
      'browser-tools',
    ]);

    for (const packId of STUDY_COACH_CAPABILITY_PACKS) {
      expect(knownIds.has(packId), `unknown capability pack: ${packId}`).toBe(true);
      expect(studyCoachSkill.relatedSkills).toContain(packId);
      expect(studyCoachSkill.content).toContain(`\`${packId}\``);
    }

    for (const relatedId of studyCoachSkill.relatedSkills ?? []) {
      expect(knownIds.has(relatedId), `unknown related skill: ${relatedId}`).toBe(true);
    }
  });

  it('covers natural discovery intents, all three shells, visible UI labels, backlinks, and honest empty-queue rules', () => {
    const { description, content } = studyCoachSkill;

    for (const intentKeyword of [
      '怎么用',
      '新手引导',
      '学习空间',
      '资料文件夹',
      '开始今日冲刺',
      '音视频',
      '笔记',
      '分屏审阅',
      '思维导图',
      '题库',
      '闪卡',
    ]) {
      expect(description).toContain(intentKeyword);
    }

    for (const label of [
      '学习桌面',
      '经典桌面',
      '移动端',
      '学习空间',
      '资料库',
      '音视频',
      '笔记',
      '思维导图',
      '题库',
      '闪卡',
      '开始今日冲刺',
      'Study Space',
      'Start Daily Sprint',
      '怎么操作',
      '帮我做',
      '跨空间零拷贝挂载',
      '[媒体@{resource_id}:{mm:ss}]',
      '1-based',
      'daily_sprint_get',
      'daily_sprint_build',
      '暂无到期复习项',
    ]) {
      expect(content).toContain(label);
    }

    expect(content.length).toBeLessThan(2400);
  });

  it('contains zero Emoji and zero engineering jargon across learner-facing strings and skill body', () => {
    const learnerStrings = [
      studyCoachSkill.name,
      studyCoachSkill.description,
      zhSkills.builtinNames['study-coach'],
      enSkills.builtinNames['study-coach'],
      zhSkills.builtinDescriptions['study-coach'],
      enSkills.builtinDescriptions['study-coach'],
    ];

    for (const text of learnerStrings) {
      expect(text?.trim()).toBeTruthy();
      expect(text).not.toMatch(EMOJI_PATTERN);
      expect(text).not.toMatch(ENGINEERING_JARGON_PATTERN);
    }

    expect(studyCoachSkill.content).not.toMatch(EMOJI_PATTERN);
    expect(studyCoachSkill.content).not.toMatch(ENGINEERING_JARGON_PATTERN);
  });
});
