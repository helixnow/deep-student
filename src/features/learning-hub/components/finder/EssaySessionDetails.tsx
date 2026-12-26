import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DstuNode } from '@/dstu/types';
import { readDraftSnapshot, type DraftSnapshot } from '../../essayQuickLook';

function SharedDraftStatus({ sessionId, zh }: { sessionId: string; zh: boolean }) {
  const [snapshot, setSnapshot] = useState<DraftSnapshot | null>(null);
  useEffect(() => {
    let active = true;
    void readDraftSnapshot(sessionId).then(result => {
      if (active) setSnapshot(result);
    });
    return () => { active = false; };
  }, [sessionId]);

  function status() {
    if (snapshot === null) return zh ? '读取中…' : 'Checking…';
    if (snapshot === 'unknown') return zh ? '暂时无法确认' : 'Status unavailable';
    if (snapshot === 0) return zh ? '暂无正文' : 'No draft text';
    return zh ? `正文 ${snapshot} 个字符` : `${snapshot} character${snapshot === 1 ? '' : 's'}`;
  }

  return <span role="status">{status()}</span>;
}

interface EssaySessionDetailsProps {
  item: DstuNode;
  summarySize?: string;
  updated: string;
}

export function EssaySessionDetails({ item, summarySize, updated }: EssaySessionDetailsProps) {
  const { i18n } = useTranslation('learningHub');
  const zh = i18n.language.startsWith('zh');
  const rounds = item.metadata?.totalRounds;
  const rows: Array<[string, React.ReactNode]> = [];
  if (item.metadata?.matchSource !== 'index' && typeof item.metadata?.snippetQuery !== 'string') {
    rows.push([zh ? '共享草稿' : 'Shared draft', <SharedDraftStatus key={item.id} sessionId={item.id} zh={zh} />]);
  }
  if (typeof rounds === 'number' && Number.isSafeInteger(rounds) && rounds >= 0) {
    rows.push([zh ? '批改轮次' : 'Reviews', rounds]);
  }
  if (summarySize) {
    rows.push([zh ? '会话摘要' : 'Summary', zh ? `${summarySize}（不含共享草稿）` : `${summarySize} (excludes draft)`]);
  }
  if (updated) rows.push([zh ? '会话更新' : 'Session updated', updated]);

  return (
    <>
      {rows.map(([label, value]) => (
        <div key={label} className="flex items-baseline gap-2">
          <dt className="w-16 shrink-0 text-muted-foreground">{label}</dt>
          <dd className="min-w-0 flex-1 text-foreground/80">{value}</dd>
        </div>
      ))}
    </>
  );
}
