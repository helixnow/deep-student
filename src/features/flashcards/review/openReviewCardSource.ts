import type { ReviewCard } from '../store/fsrsReviewStore';
import { cardMediaSourceTexts, findLibraryCard, openCardSourceTarget, resolveCardSource } from '../cardSource';

/**
 * 复习中点「查看出处」：若卡片自身已带 `_source_anchor` 语义锚点则直接跳转；
 * 否则按卡片 id 回查卡片库补齐，再按统一优先级打开。没有任何出处时返回 false，由界面提示。
 */
export async function openReviewCardSource(
  card: ReviewCard,
  isCurrent = () => true,
  beforeNavigate?: () => void,
): Promise<boolean> {
  const directAnchor = resolveCardSource({ extraFields: card.extraFields });
  if (directAnchor?.kind === 'anchor') {
    beforeNavigate?.();
    await openCardSourceTarget(directAnchor, 'flashcards-review');
    return true;
  }

  const reviewTexts = cardMediaSourceTexts({
    back: card.back,
    front: card.front,
    text: card.text,
    extra_fields: card.extraFields,
  });
  let libraryCard;
  try {
    libraryCard = card.ankiCardId ? await findLibraryCard(card.ankiCardId) : null;
  } catch (error) {
    if (!isCurrent()) return false;
    // 离线时仍可使用卡面中自带的页码或时间戳。缺少线索时交给界面显示读取失败。
    const fallback = resolveCardSource({ extraFields: card.extraFields }, reviewTexts);
    if (!fallback) throw error;
    beforeNavigate?.();
    await openCardSourceTarget(fallback, 'flashcards-review');
    return true;
  }
  if (!isCurrent()) return false;
  const texts = libraryCard ? [...cardMediaSourceTexts(libraryCard), ...reviewTexts] : reviewTexts;
  const target = resolveCardSource(
    libraryCard
      ? {
          ...libraryCard,
          extraFields: { ...(libraryCard.extra_fields ?? {}), ...(card.extraFields ?? {}) },
        }
      : { extraFields: card.extraFields },
    texts,
  );
  if (!target) return false;
  beforeNavigate?.();
  await openCardSourceTarget(target, 'flashcards-review');
  return true;
}
