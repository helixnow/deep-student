import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { deepScholarSkill } from '../builtin/dstu-memory-orchestrator';
import { vfsMemorySkill } from '../builtin-tools/vfs-memory';

// Preserve depth calibration without forcing a profile search on unrelated tasks.
describe('profile recall contract (issue #90)', () => {
  describe('deep-student skill prompt', () => {
    it('keeps calibration available for ordinary questions without a mandatory query', () => {
      expect(deepScholarSkill.content).toContain('普通知识/概念问答');
      expect(deepScholarSkill.content).toContain('线性回归是什么');
      expect(deepScholarSkill.content).toContain('信息充分时可以直接回答');
      expect(deepScholarSkill.content).not.toContain('唯一例外是纯寒暄');
      expect(deepScholarSkill.content).not.toContain('个人背景 学习阶段');
    });

    it('preserves simultaneous goals, scoped decisions and revision checks', () => {
      expect(deepScholarSkill.content).toContain('不要假定各科水平相同');
      expect(deepScholarSkill.content).toContain('本轮实际使用的全部来源句柄');
      expect(deepScholarSkill.content).toContain('review_required');
      expect(deepScholarSkill.content).toContain('关闭记忆或拒存');
    });

    it('provides a direct path even if indexing is incomplete', () => {
      for (const name of ['builtin-study_evidence','builtin-study_publish']) {
        expect(deepScholarSkill.allowedTools).toContain(name);
        expect(deepScholarSkill.content).toContain(name);
      }
      expect(deepScholarSkill.content).toContain('索引未覆盖时仍可读');
    });

    it('separates earlier records, current claims and recipient-specific permission to disclose', () => {
      const { content } = deepScholarSkill;
      expect(content).toContain('无法确认是同一事项时，分开处理');
      expect(content).toContain('仅给原文直接支持的说法标注该条记忆的编号');
      expect(content).toContain('本轮用户提供的信息不要借用记忆编号');
      expect(content).toContain('私下向用户核实，确认变更后再更新');
      expect(content).toContain('正文、备选措辞和附言，只能转述用户明确授权向该收件人披露的记忆');
    });

    it('documents depth calibration against the injected learner profile', () => {
      expect(deepScholarSkill.content).toContain('画像深度校准');
      expect(deepScholarSkill.content).toContain('<learner_profile>');
      // 画像不含阶段身份事实 → 可以检索"偏好/个人背景"的 fact 记忆
      expect(deepScholarSkill.content).toContain('偏好/个人背景');
      expect(deepScholarSkill.content).toContain('不超纲');
      // 画像可能为空（新用户/记忆关闭/隐私模式）时的兜底
      expect(deepScholarSkill.content).toContain('画像可能为空');
    });

    it('keeps the retrieval tools available to the skill', () => {
      expect(deepScholarSkill.allowedTools).toContain('builtin-unified_search');
      expect(deepScholarSkill.allowedTools).toContain('builtin-memory_search');
      expect(deepScholarSkill.allowedTools).toContain('builtin-learner_profile_get');
    });
  });

  describe('vfs-memory skill prompt', () => {
    it('clarifies that auto-injection does not cover stage identity facts', () => {
      expect(vfsMemorySkill.content).toContain(
        '学习阶段/年级/专业方向等身份事实',
      );
      expect(vfsMemorySkill.content).toContain('偏好/个人背景');
      expect(vfsMemorySkill.content).toContain(
        '当前上下文充分时可以直接作答',
      );
    });

    it('keeps the learner_profile_get description consistent with backend injection', () => {
      const tool = vfsMemorySkill.embeddedTools?.find(
        (candidate) => candidate.name === 'builtin-learner_profile_get',
      );
      expect(tool?.description).toContain('系统只提供部分画像，薄弱知识点按需读取');
    });
  });

  describe('backend injection source contract', () => {
    // vfs-memory 声称"系统只提供部分画像，薄弱知识点按需读取"——用源码契约钉住该事实，
    // 后端注入路径变化时此测试会失败，提醒同步更新技能提示词。
    const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf-8');
    const promptBuilderSource = read('host/plugins/chat-pipeline/src/prompt-builder.ts');
    const capabilitiesSource = read('host/plugins/chat-pipeline/src/execution-capabilities.ts');

    it('injects the learner profile block into the system prompt', () => {
      expect(promptBuilderSource).toContain('<learner_profile>');
      expect(promptBuilderSource).toContain('.withLearnerProfile(input.learnerProfile ?? null)');
      expect(capabilitiesSource).toContain('export function loadLearnerProfileBlock');
    });

    it('skips injection when memory is disabled, so the profile block is conditional', () => {
      expect(capabilitiesSource).toContain('if (memoryEnabled === false) return null;');
    });
  });
});
