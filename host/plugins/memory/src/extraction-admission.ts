/**
 * Conservative source screening before extraction. In mixed turns the
 * assistant's reply can echo excluded material, so only send the surviving
 * user clauses to the extractor. Never log or store the excluded text.
 */
const OPT_OUT = /(?:ignore (?:this|it)(?: part)? for memory)|(?:别|不要|不准|禁止|无需|不必|勿)(?:(?:把|将).{0,32}?)?(?:保存|记录|记住|记下|记(?:了|[。！？!?,，]|$)|(?:放|写|存|加|收)(?:入|进|到).{0,10}记忆)|(?:do not|don['’]?t|never)\s+(?:remember|save|store|record|(?:add|put|write|keep)\b.{0,48}\bmemory)\b|\boff[ -]the[ -]record\b/i;
const TURN_WIDE = /(?:这|整|本)(?:个|一)?(?:句话|段|次|轮|条|场|些|件|对话|聊天)|任何信息|全部|所有|\b(?:this|anything|conversation|record)\b/i;
const EXPLICIT_SAVE = /(?:请|帮我)(?:一直|长期|永久|务必)?(?:记住|保存|记录)|\bplease remember\b/i;

export interface AdmittedSource {
  text: string;
  mixed: boolean;
}

// This is only a pre-provider veto for explicit storage prohibitions. The
// model handles attribution, temporary requests, mixed intent and corrections.
// A quoted prohibition may itself be private, so withholding wins on doubt.
export function admitExtractionSource(user: string): AdmittedSource | null {
  if (!OPT_OUT.test(user)) return { text: user, mixed: false };
  if (TURN_WIDE.test(user) || !EXPLICIT_SAVE.test(user)) return null;
  const permitted = user.split(/[。！？!?\n；;]|\.\s+/u)
    .filter(part => part.trim() && !OPT_OUT.test(part));
  const text = permitted.join('。');
  return text ? { text, mixed: true } : null;
}
