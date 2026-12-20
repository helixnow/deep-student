// 模型可能将推荐选项放在非首位，保留标签与标记的对应关系。
const RECOMMENDED_SUFFIX_RE =
  /[\s·\-—–]*(?:[(（[【]\s*(?:recommended|推荐|建议)\s*[)）\]】]|[-—–]\s*(?:recommended|推荐))\s*$/i;

export function stripRecommendedMarker(label: string): string {
  const stripped = label.replace(RECOMMENDED_SUFFIX_RE, '').trim();
  return stripped || label;
}

export function parseAskUserOption<T extends { label: string }>(option: T) {
  const original = option.label.trim();
  const label = stripRecommendedMarker(original);
  return { ...option, label, isRecommended: label !== original };
}
