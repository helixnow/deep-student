import { CustomAnkiTemplate, AnkiCard } from '../types';
import {
  renderAnkiTemplate,
  templateIssueMessage,
  type AnkiRenderOptions,
  type AnkiSpecialFields,
  type TemplateRenderResult,
} from './ankiTemplateEngine';
import { namedCardSides, resolveTemplateFieldKey } from '@/utils/templateFieldNames';
import { humanizeCitationMarkers } from '@/components/anki/utils/cardCitations';

/** renderCard 可接受的宽松卡片形态（历史上大量调用方传入非标准卡片对象） */
export type RenderableCard = (AnkiCard | Record<string, unknown>) & {
  fields?: Record<string, unknown>;
  extra_fields?: Record<string, unknown>;
};

/** 单卡渲染的可选项（新增 API，均为可选、不影响既有行为） */
export interface RenderCardOptions {
  /** cloze 多卡序号（c1/c2...）；缺省时正面隐藏全部 cloze */
  clozeOrdinal?: number | null;
  /** {{Deck}} / {{Subdeck}} / {{Card}} / {{Type}} 等特殊字段的来源 */
  special?: Partial<AnkiSpecialFields>;
  /** [sound:...] 处理策略，默认 badge */
  soundStrategy?: AnkiRenderOptions['soundStrategy'];
}

/** 结构化的单卡渲染结果（供 UI 内联展示渲染错误） */
export interface DetailedCardRenderResult {
  front: TemplateRenderResult;
  back: TemplateRenderResult;
}

/**
 * 统一的模板渲染服务
 * 供预览、导出等功能使用
 */
export class TemplateRenderService {
  /**
   * 渲染单张卡片
   */
  static renderCard(
    card: RenderableCard,
    template: CustomAnkiTemplate
  ): { front: string; back: string } {
    const detailed = this.renderCardDetailed(card, template);
    return { front: detailed.front.html, back: detailed.back.html };
  }

  /**
   * 渲染单张卡片并返回结构化结果（含渲染问题列表，永不抛出）。
   * 新增 API：正面结果会自动注入到背面模板的 {{FrontSide}}。
   */
  static renderCardDetailed(
    card: RenderableCard,
    template: CustomAnkiTemplate,
    options: RenderCardOptions = {}
  ): DetailedCardRenderResult {
    try {
      return this.renderCardDetailedUnsafe(card, template, options);
    } catch (error: unknown) {
      // 兜底：数据准备阶段的异常也结构化返回，绝不让白屏异常穿透到 UI
      const message = error instanceof Error ? error.message : String(error);
      const failure: TemplateRenderResult = {
        html: '',
        issues: [
          {
            code: 'render-exception',
            message: templateIssueMessage('card_render_failed', '卡片渲染失败：{{message}}', { message }),
          },
        ],
        ok: false,
      };
      return { front: failure, back: { ...failure, issues: [...failure.issues] } };
    }
  }

  private static renderCardDetailedUnsafe(
    card: RenderableCard,
    template: CustomAnkiTemplate,
    options: RenderCardOptions = {}
  ): DetailedCardRenderResult {
    // 构建渲染数据
    const normalizedData = this.humanizeCitations(this.prepareRenderData(card, template));
    this.emitTemplateMismatchDebug(card, template, normalizedData);

    const special: AnkiSpecialFields = {
      tags: this.resolveTags(normalizedData),
      noteTypeName: template.note_type,
      cardName: template.name,
      ...options.special,
    };

    const front = renderAnkiTemplate(template.front_template, normalizedData, {
      side: 'front',
      clozeOrdinal: options.clozeOrdinal ?? null,
      special,
      soundStrategy: options.soundStrategy,
    });

    const back = renderAnkiTemplate(template.back_template, normalizedData, {
      side: 'back',
      frontSide: front.html,
      clozeOrdinal: options.clozeOrdinal ?? null,
      special,
      soundStrategy: options.soundStrategy,
    });

    return { front, back };
  }

  /**
   * 批量渲染卡片
   */
  static batchRender(
    cards: AnkiCard[],
    template: CustomAnkiTemplate
  ): AnkiCard[] {
    return cards.map(card => {
      const { front, back } = this.renderCard(card, template);
      return {
        ...card,
        front: front || card.front, // 保护：如果渲染失败，保留原值
        back: back || card.back,     // 保护：如果渲染失败，保留原值
        // 保留原始的 extra_fields，后端导出时需要这些数据
        extra_fields: card.extra_fields
      };
    });
  }

  /** 字段里的聊天引用标记（[PDF@id:1]、[知识库-1]…）转成可读文字，避免复习时露出内部 ID */
  private static humanizeCitations<T extends Record<string, unknown>>(data: T): T {
    const next: Record<string, unknown> = { ...data };
    for (const [key, value] of Object.entries(next)) {
      if (typeof value === 'string') next[key] = humanizeCitationMarkers(value);
    }
    return next as T;
  }

  private static resolveTags(renderData: Record<string, unknown>): string[] | string | undefined {
    const raw = renderData.Tags ?? renderData.tags;
    if (raw === undefined || raw === null) return undefined;
    if (Array.isArray(raw)) return raw.map(item => String(item));
    return String(raw);
  }

  /**
   * 准备渲染数据
   * 将 extra_fields 中的 JSON 字符串解析为对象
   */
  private static prepareRenderData(card: RenderableCard, template: CustomAnkiTemplate): Record<string, unknown> {
    const source = card as Record<string, unknown>;
    const fields: Record<string, unknown> = { ...card.fields, ...card.extra_fields };
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'string' && (value.startsWith('[') || value.startsWith('{'))) {
        try {
          fields[key] = JSON.parse(value);
        } catch {
          // Cloze syntax and other plain text can also start with a brace.
        }
      }
    }

    // Only note content is eligible for aliases. Record IDs and scheduling
    // attributes must not populate a missing template field such as "ID".
    const content: Record<string, unknown> = {
      Front: source.front ?? source.Front ?? '',
      Back: source.back ?? source.Back ?? '',
      Tags: source.tags ?? source.Tags ?? [],
      Text: source.text ?? source.Text ?? '',
    };
    const data: Record<string, unknown> = { ...content, ...fields };

    const declared = Array.isArray(template.fields) ? template.fields : [];
    // Old notes may only contain core front/back. Recover only a primary
    // question/answer, never a supplemental hint such as Explanation.
    const { question, answer } = namedCardSides(declared);
    for (const field of declared) {
      if (!field) continue;
      // Resolve against original keys before creating aliases. Keep ambiguous
      // and absent fields blank so Mustache cannot borrow a sibling or metadata.
      const key = resolveTemplateFieldKey(fields, field, declared);
      if (key !== undefined) {
        data[field] = key === null ? '' : fields[key];
        continue;
      }
      if (Object.hasOwn(data, field)) continue;
      const direct = resolveTemplateFieldKey(content, field, declared);
      if (direct !== undefined) data[field] = direct === null ? '' : content[direct];
      else if (field === question) data[field] = data.Front;
      else if (field === answer) data[field] = data.Back;
      else data[field] = '';
    }
    return data;
  }

  private static emitTemplateMismatchDebug(
    card: RenderableCard,
    template: CustomAnkiTemplate,
    renderData: Record<string, any>,
  ): void {
    const requiredFields = Object.entries(template.field_extraction_rules ?? {})
      .filter(([, rule]) => Boolean(rule?.is_required))
      .map(([key]) => key);

    if (requiredFields.length === 0) return;

    const missing = requiredFields.filter((field) => {
      const lower = field.toLowerCase();
      const value = renderData[field] ?? renderData[lower];
      if (value === undefined || value === null) return true;
      if (typeof value === 'string') return value.trim().length === 0;
      if (Array.isArray(value)) return value.length === 0;
      return false;
    });

    if (missing.length === 0) return;

    try {
      const cardId = typeof (card as Record<string, unknown>).id === 'string'
        ? (card as Record<string, string>).id
        : '?';
      window.dispatchEvent(new CustomEvent('chatanki-debug-lifecycle', {
        detail: {
          level: 'warn',
          phase: 'render:stack',
          summary: `template data missing required=${missing.join(',')} card=${cardId.slice(0, 8)} template=${template.id}`,
          detail: {
            cardId: cardId === '?' ? null : cardId,
            templateId: template.id,
            templateName: template.name,
            missingRequiredFields: missing,
            availableKeys: Object.keys(renderData).slice(0, 40),
          },
        },
      }));
    } catch {
      // debug only
    }
  }

  /**
   * 预渲染卡片用于导出
   * 返回渲染后的卡片，保留原始数据用于调试
   */
  static prerenderForExport(
    card: AnkiCard,
    _template: CustomAnkiTemplate
  ): AnkiCard {
    // 统一策略：导出阶段不做整卡HTML预渲染，避免与后端模板二次套壳
    // 保持 card.fields / extra_fields 以供后端按模板字段渲染
    return card;
  }

  /**
   * 检查卡片是否需要预渲染
   * 如果卡片有 extra_fields 且使用了复杂模板，则需要预渲染
   */
  static needsPrerender(_card: AnkiCard, _template?: CustomAnkiTemplate): boolean {
    // 统一策略：导出阶段一律不做前端预渲染
    return false;
  }
}
