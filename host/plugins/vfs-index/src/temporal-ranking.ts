type EditionHit = { hit: {
  title: string | null; text: string;
  identity?: { resourceId: string }; resourceId?: string | null;
} };

// Titles are used to identify sibling editions only. Never globally boost an
// unrelated assignment just because it happens to have the requested date.
const editions = {
  draft: /征求意见稿|草案|草稿|初稿|拟稿|\bdraft\b/iu,
  plan: /预告|(?<=季|学期|年度|\s)计划(?=\s|$|[，,。])|拟定|\b(?:preview|planned)\b/iu,
  old: /旧版|历史版|过期|废止|作废|已撤销|\b(?:obsolete|superseded|archived|old version)\b/iu,
  revision: /修订(?:版|稿|本)|修正版|更新版|\brevised(?: edition)?\b/iu,
  final: /正式(?:版|稿|定稿)?|定稿|终稿|最终版(?:本)?|\bfinal(?: version)?\b/iu,
};
const seasons = [
  /春(?:季|学期)|\bspring\b/iu, /夏(?:季|学期)|\bsummer\b/iu,
  /秋(?:季|学期)|\b(?:autumn|fall)\b/iu, /冬(?:季|学期)|\bwinter\b/iu,
];
const date = /(?<!\d)((?:19|20)\d{2})(?!\d)(?:\s*年?\s*([一二三四五六七八九十]{1,3}|\d{1,2})\s*月(?:\s*([一二三四五六七八九十]{1,3}|\d{1,2})[日号])?|[-/.](\d{1,2})(?!\d)(?:[-/.](\d{1,2})(?!\d))?|\s*年)?/gu;
const months = '一 二 三 四 五 六 七 八 九 十 十一 十二'.split(' ');
const markers = new RegExp([date, ...seasons, ...Object.values(editions)].map(r => r.source).join('|'), 'giu');
// A negated clause ends at a contrast as well as a punctuation boundary.
const positive = (text: string) => text.replace(/而是|\bbut\b/giu, ',').replace(/(?:不适用|不含|排除|不是|不要|而非|不包括|别拿|别用|勿用|\b(?:not|except|excluding)\b)[^。，,;；\n]*/giu, '');

const range = /(?:年|月|日|号|\d)\s*(?:以前|以后|之前|之后|以来|起至|至今|前|后)|早于|晚于|截至|\b(?:before|after|until|since|between)\b/iu;
const publication = /发布|印发|公布|published|issued/iu;
const effectivePeriod = /(?:适用于|适用学期[：:]?|生效学期[：:]?|effective (?:from|for))\s*((?:19|20)\d{2}年?\s*(?:(?:春|夏|秋|冬)(?:季|学期)|spring|summer|fall|autumn|winter)?)/giu;
const withdrawn = /(?:本|此|该)(?:稿|版本?|文件|通知|方案|规定|文档)\s*(?:已(?:经)?|现已)?(?:废止|作废|撤销|失效)|\bthis (?:document|edition|version) (?:has been |is )?(?:revoked|obsolete|superseded)\b/iu;

function parseNumber(value: string): number {
  const tens = /^([二三]?)十([一二三四五六七八九]?)$/u.exec(value);
  if (!tens) return Number(value) || months.indexOf(value) + 1;
  return (tens[1] === '三' ? 30 : tens[1] === '二' ? 20 : 10) + months.indexOf(tens[2]!) + 1;
}

// Keep a month/day query yearless. February 29 is possible without a year.
const spokenDay = /(?<![\d一二三四五六七八九十])([一二三四五六七八九十]{1,2}|\d{1,2})\s*月\s*([一二三四五六七八九十]{1,3}|\d{1,2})\s*[号日]/u;
const calendarDate = new RegExp(date.source + '|' + spokenDay.source, 'gu');

export function normalizeCalendarDates(text: string): string {
  return text.replace(calendarDate, (raw, year, cm, cd, nm, nd, monthOnly, dayOnly) => {
    const m = cm ?? nm ?? monthOnly, d = cd ?? nd ?? dayOnly;
    if (!m) return year;
    const month = parseNumber(m), day = parseNumber(d ?? '');
    if (!month || month > 12 || (d && (!day || day > new Date(Date.UTC(Number(year ?? 2000), month, 0)).getUTCDate()))) return raw;
    return [year, String(month).padStart(2, '0'), day && String(day).padStart(2, '0')].filter(Boolean).join('-');
  });
}

function evidence(raw: string) {
  const text = positive(raw);
  const matches = [...text.matchAll(date)];
  const years = new Set(matches.map(m => m[1]));
  const periods = new Set(matches.map(m => parseNumber(m[2] ?? m[4] ?? '')).filter(Boolean));
  const days = new Set(matches.map(m => parseNumber(m[3] ?? m[5] ?? '')).filter(Boolean));
  for (const match of text.matchAll(/(\d{1,2})[日号]/gu)) days.add(Number(match[1]));
  const matchedSeasons = seasons.filter(re => re.test(text));
  // A revoked draft is a single requested edition, not a comparison of
  // two versions. Keep explicit comparisons ('旧版和草稿') ambiguous.
  const roleText = text.replace(/(?:废止|作废|撤销)(?:了)?的(?=征求意见稿|草稿|初稿|草案|拟稿)/gu, '');
  const roles = (Object.keys(editions) as Array<keyof typeof editions>).filter(k => editions[k].test(roleText));
  const match = matches.find(m => m[2] || m[4]);
  const month = match?.[2] ?? match?.[4] ?? '';
  return {
    ambiguous: years.size > 1 || periods.size > 1 || days.size > 1 || matchedSeasons.length > 1,
    year: matches[0]?.[1],
    month: parseNumber(month),
    day: parseNumber(match?.[3] ?? match?.[5] ?? ''),
    season: seasons.findIndex(re => re.test(text)) + 1,
    published: publication.test(text),
    comparingEditions: roles.length > 1,
    edition: roles[0],
  };
}

function orderKey(wanted: ReturnType<typeof evidence>, hit: EditionHit['hit']): number {
  const title = evidence(hit.title ?? '');
  const lead = evidence(hit.text.split(/[。；;\n]/u, 1)[0] ?? '');
  const body = !lead.year && rename.test(hit.text) ? evidence(hit.text) : lead;
  // A summary mentioning an old version cannot override an explicit title.
  // A notice can be released in December for the next spring semester.
  // Apply explicit scope only to applicability questions, never to a request
  // for the publication date. Do not infer an academic term from a month.
  const applicable = wanted.published ? [] : [...new Set(Array.from(positive(hit.text).matchAll(effectivePeriod), m => m[1]!))];
  const scope = applicable.length === 1 ? evidence(applicable[0]!) : undefined;
  const year = scope?.year ?? title.year ?? (!body.ambiguous ? body.year : undefined);
  const samePeriod = !body.ambiguous && (!title.year || !body.year || title.year === body.year);
  const month = !scope && (title.month || (samePeriod && body.month));
  const day = !scope && (title.day || (samePeriod && body.day));
  const season = scope?.season || title.season || (samePeriod && body.season);
  const edition = title.edition ?? body.edition;
  // A withdrawal of this document is stronger than a stale 'final' title.
  // References to earlier drafts in a replacement document do not qualify.
  const revoked = withdrawn.test(hit.text);
  if (title.ambiguous || (wanted.year && !year)) return 0;
  if (wanted.year && year && year !== wanted.year) return -2;
  if ((wanted.month && month && month !== wanted.month) || (wanted.day && day && day !== wanted.day)
    || (wanted.season && season && season !== wanted.season)) return -1;
  const exact = (!wanted.month || month === wanted.month) && (!wanted.day || day === wanted.day)
    && (!wanted.season || season === wanted.season);
  if (revoked && wanted.edition !== 'old' && wanted.edition !== 'draft') return 0;
  const status = wanted.edition ? (edition === wanted.edition || (revoked && wanted.edition === 'old') ? 1 : edition ? -1 : 0)
    : (edition === 'final' || edition === 'revision' ? 1 : edition === 'draft' || edition === 'plan' ? -1 : 0);
  // When both are in the requested year, a known matching edition with an
  // unspecified month outranks a known *different* edition in that month.
  return 2 + (exact ? 1 : 0) + status + (scope && exact ? 1 : 0);
}

export function editionIntent(query: string) {
  const wanted = evidence(query);
  if (range.test(query) || wanted.ambiguous || wanted.comparingEditions) return null;
  return wanted.year || wanted.edition || wanted.season ? wanted : null;
}

// A single explicit document reference can join an original notice to its
// amendments. Multiple references are not a unique key (e.g. a catalogue).
export function documentReference(text: string): string | undefined {
  const ids = new Set(text.match(/(?<![A-Za-z0-9_-])[A-Z]+-\d+(?![A-Za-z0-9_-])/gu));
  return ids.size === 1 ? [...ids][0] : undefined;
}

export function comparesPeriods(query: string): boolean {
  const intent = evidence(query);
  return intent.ambiguous || intent.comparingEditions || range.test(query) || /比较|对比|区别|差异/u.test(query);
}

/** Day-specific recall is about when an event occurred, not which note the
 * user edited most recently. Never infer a year from a month and day. */
export function requestedCalendarDay(query: string): ((text: string) => boolean) | null {
  if (comparesPeriods(query) || positive(query) !== query) return null;
  const dates = [...query.matchAll(calendarDate)];
  if (dates.length !== 1) return null;
  const day = normalizeCalendarDates(dates[0]![0]);
  if (!/^(?:\d{4}-)?\d{2}-\d{2}$/u.test(day)) return null;
  // Invalid ISO input survives normalization unchanged.
  const [d, m, y = 2000] = day.split('-').reverse().map(Number);
  if (!m || m > 12 || !d || d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return null;
  const match = new RegExp('(?<!\\d)' + day + '(?!\\d)', 'u');
  return text => match.test(normalizeCalendarDates(text));
}

export function declaresReference(text: string, ref: string): boolean {
  const before = text.slice(0, text.indexOf(ref)).trimEnd();
  return /(?:编号|文号|材料单|代号|单号|notice|reference|ref\.?)\s*[:：]?$/iu.test(before);
}

function revision(text: string): number {
  const change = /(?:第([一二三四五六七八九十]|\d+)次)?(?:更正|变更|改在|改为|调整为|实际[^。；]*结算|relocated)/iu.exec(text);
  return change ? parseNumber(change[1] ?? '1') : 0;
}

// A classroom number is not a join key. A separate correction must itself
// identify the notice and not contradict the requested period.
export function referencesNotice(text: string, ref: string, query: string): boolean {
  if (!text.trimStart().startsWith(ref) || !revision(text)) return false;
  const period = evidence(text);
  const requested = evidence(query);
  return !period.ambiguous && !(requested.year && period.year && requested.year !== period.year)
    && !(requested.season && period.season && requested.season !== period.season);
}

function collectLinkedEvidence<T extends EditionHit>(query: string, rows: T[]): T[] {
  const first = rows[0]?.hit;
  if (!first) return rows;
  const ref = documentReference(first.text);
  if (!ref) return rows;
  const id = first.identity?.resourceId ?? first.resourceId;
  const same = rows.filter(({ hit }) => documentReference(hit.text) === ref);
  const declarations = same.filter(({ hit }) => declaresReference(hit.text, ref));
  const historical = /原先|原定|最初|当时|旧版|原文/u.test(query);
  const primary = declarations.length === 1 ? declarations[0] : undefined;
  const numbered = !declarations.length && same.every(({ hit }) => hit.text.trimStart().startsWith(ref))
    && same.some(({ hit }) => /更正|勘误/u.test(hit.text));
  const linked = new Set(same.filter(row => {
    const hit = row.hit;
    if (row === rows[0] || (id && (hit.identity?.resourceId ?? hit.resourceId) === id)) return true;
    if (numbered) return historical || referencesNotice(hit.text, ref, query);
    if (!primary) return false;
    if (primary === rows[0]) return referencesNotice(hit.text, ref, query);
    return historical && row === primary && referencesNotice(first.text, ref, query);
  }));
  if (linked.size < 2) return rows;
  const ordered = [...linked];
  if (historical || /最新|现在|当前|现行|最终|改到|更正|变更|勘误/u.test(positive(query))) {
    ordered.sort((a, b) => (historical ? 1 : -1) * (revision(a.hit.text) - revision(b.hit.text)));
  }
  return [...ordered, ...rows.filter(row => !linked.has(row))];
}

function subjectOf(title: string | null): string | undefined {
  return title?.replace(/\s*[A-Z]+-\d+$/u, '').replace(/(?:工作手册|手册|答疑|指南|通知)$/u, '').trim();
}

const rename = /(?:现已?|正式)?(?:改名为|更名为|改称|更名至)/u;

// A rename notice provides an explicit bridge between otherwise unrelated
// titles. Only use the former name when the query itself names that entity.
function formerName(text: string, query: string): string | undefined {
  const marker = rename.exec(text);
  if (!marker) return;
  const prefix = text.slice(0, marker.index).replace(/[”」》]$/u, '');
  const name = prefix.split(/[。；，,：:“「《将把\n]/u).at(-1)?.trim()
    .replace(/(?:因[^。；，,]*|在\d{4}年?[春夏秋冬]季?)$/u, '');
  return name && query.includes(name) ? name : undefined;
}

// A handbook can contain historical examples from another term. Only
// rearrange its own slots when passages explicitly name competing terms.
// An undated checklist remains ahead of a known different term.
function orderPassages<T extends EditionHit>(rows: T[], year: string, season: number): void {
  const slots = new Map<string, number[]>();
  rows.forEach(({ hit }, index) => {
    const id = hit.identity?.resourceId ?? hit.resourceId;
    if (!id) return;
    const indices = slots.get(id) ?? [];
    indices.push(index);
    slots.set(id, indices);
  });
  for (const indices of slots.values()) {
    if (indices.length < 2) continue;
    const pages = indices.map(index => {
      const row = rows[index]!;
      const terms = [...positive(row.hit.text).matchAll(/((?:19|20)\d{2})年?\s*([春夏秋冬](?:季|学期))/gu)];
      const match = terms.some(term => term[1] === year && seasons[season - 1]!.test(term[2]!));
      return { row, priority: match ? 1 : terms.length ? -1 : 0 };
    });
    if (!pages.some(p => p.priority === 1) || !pages.some(p => p.priority === -1)) continue;
    pages.sort((a, b) => b.priority - a.priority);
    indices.forEach((index, i) => { rows[index] = pages[i]!.row; });
  }
}

/** Preserve original inter-topic order, ties, object identity and provenance. */
export function rankTemporalCandidates<T extends EditionHit>(query: string, hits: readonly T[]): T[] {
  const result = [...hits];
  const wanted = editionIntent(query);
  if (comparesPeriods(query)) return result;
  if (!wanted) return collectLinkedEvidence(query, result);
  const aliases = new Set<string>();
  // An exact subject preceding a calendar date may appear on both the
  // applicable handbook and an ancillary notice. Require an explicit
  // applicability declaration and a title anchored to the same subject.
  const subject = /^([\p{Script=Han}]+)\s*(?:19|20)\d{2}/u.exec(query)?.[1];
  // Explicitly named groups permit a historical notice and an unsuffixed
  // forward to be compared even if neither title contains the group name.
  const groupName = /([\p{Script=Han}]+)\s*([A-Za-z])\s*组/u.exec(query);
  if (groupName) aliases.add(groupName[1]!.replace(/^年/u, '') + groupName[2]! + '组');
  let scopedSubject: string | undefined;
  const passages = new Map<string, string[]>();
  for (const { hit } of hits) {
    const alias = formerName(hit.text, query);
    if (alias) aliases.add(alias);
    if (subject && subjectOf(hit.title) === subject && hit.text.search(effectivePeriod) !== -1) scopedSubject = subject;
    const id = hit.identity?.resourceId ?? hit.resourceId;
    if (id) {
      const parts = passages.get(id) ?? [];
      parts.push(hit.text);
      passages.set(id, parts);
    }
  }
  const cohorts = new Set(query.match(/[一二三四五六七八九十0-9]+班/gu));
  const cohort = cohorts.size === 1 ? [...cohorts][0] : undefined;
  const groups = new Map<string, number[]>();
  hits.forEach(({ hit }, index) => {
    const content = groupName ? hit.text.replace(/\s+/gu, '') : hit.text;
    const alias = [...aliases].find(name => content.includes(name) || hit.title?.includes(name))
      ?? (scopedSubject && subjectOf(hit.title) === scopedSubject ? scopedSubject : undefined);
    const topic = alias ?? hit.title?.replace(markers, ' ').toLowerCase().replace(/[\s\p{P}]+/gu, ' ').trim();
    if (!topic) return;
    const group = groups.get(topic) ?? [];
    group.push(index);
    groups.set(topic, group);
  });
  for (const [topic, positions] of groups) {
    if (positions.length < 2) continue;
    // A scope or withdrawal on a different page applies to the resource.
    // Preserve the best matching passage as the lead and keep citations intact.
    const keys = new Map<string, number>();
    const ranked = positions.map(index => {
      const entry = hits[index]!;
      const id = entry.hit.identity?.resourceId ?? entry.hit.resourceId;
      const text = id ? passages.get(id)!.join('\n') : entry.hit.text;
      const declaredClass = aliases.has(topic) && cohort ? text.match(/[一二三四五六七八九十0-9]+班/u)?.[0] : null;
      const key = (id ? keys.get(id) : undefined) ?? (declaredClass && declaredClass !== cohort
        ? -3 : orderKey(wanted, { ...entry.hit, text }));
      if (id) keys.set(id, key);
      return { entry, key };
    });
    ranked.sort((a, b) => b.key - a.key);
    positions.forEach((index, i) => { result[index] = ranked[i]!.entry; });
  }
  if (wanted.year && wanted.season && !wanted.published) orderPassages(result, wanted.year, wanted.season);
  return collectLinkedEvidence(query, result);
}
