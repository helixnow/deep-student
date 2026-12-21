import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from '@phosphor-icons/react';
import { DsButton } from '../ui/DsButton';
import { Input } from '../ui/shad/Input';
import { splitTagDraft } from '@/utils/tagDraft';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

export function appendSkillIds(value: string[], additions: string[]) {
  const seen = new Set(value.map((id) => id.toLowerCase()));
  const next = [...value];
  for (const raw of additions) {
    const id = raw.trim();
    if (id && !seen.has(id.toLowerCase())) {
      next.push(id);
      seen.add(id.toLowerCase());
    }
  }
  return next;
}

// Unlike a transient filter, the unfinished token is part of the skill draft.
// Keep it controlled so a tab or layout change cannot discard the last ID.
export function SkillIdListInput({ id, value, draft, onChange }: {
  id: string;
  value: string[];
  draft: string;
  onChange: (value: string[], draft: string) => void;
}) {
  const { t } = useTranslation(['skills', 'common']);
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex min-h-10 flex-wrap items-center gap-1.5 rounded-md border border-transparent px-2 py-2 hover:bg-[var(--interactive-hover)] focus-within:border-border/60 focus-within:ring-1 focus-within:ring-border/50">
      {value.map((token, index) => (
        <span key={token} className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted/50 px-2 py-0.5 text-xs">
          <span className="min-w-0 [overflow-wrap:anywhere]">{token}</span>
          <DsButton
            type="button" variant="ghost" size="icon"
            className="rounded hover:bg-[var(--interactive-hover)]"
            aria-label={`${t('common:remove')} ${token}`}
            onClick={() => {
              onChange(value.filter((_, i) => i !== index), draft);
              input.current?.focus();
            }}
          >
            <X size={12} />
          </DsButton>
        </span>
      ))}
      <Input
        id={id}
        ref={input}
        aria-describedby={`${id}-hint`}
        value={draft}
        placeholder={t('skills:editor.skill_list_placeholder')}
        onChange={(event) => {
          const { tokens, rest } = splitTagDraft(event.currentTarget.value);
          onChange(appendSkillIds(value, tokens), rest);
        }}
        onKeyDown={(event) => {
          if (isComposingKeyEvent(event)) return;
          if (event.key === 'Backspace' && !draft && value.length) {
            event.preventDefault();
            onChange(value.slice(0, -1), '');
          } else if (event.key === 'Enter' || event.key === ',' || (event.key === 'Tab' && draft.trim())) {
            event.preventDefault();
            onChange(appendSkillIds(value, [draft]), '');
          }
        }}
        className="h-6 min-w-[8ch] flex-1 border-none px-0 py-0 focus-visible:ring-0"
      />
    </div>
  );
}
