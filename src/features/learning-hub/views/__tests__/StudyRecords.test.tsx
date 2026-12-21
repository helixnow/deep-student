import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StudyRecords } from '../StudyRecords';
import { manageStudyRecords } from '@/api/memoryApi';
const active = vi.hoisted(() => ({ id: 'current' }));
vi.mock('@/features/chat/core/session/sessionManager',()=>({
  sessionManager:{getCurrentSessionId:()=>active.id,subscribe:()=>()=>{}},
}));
vi.mock('react-i18next',()=>({ useTranslation:()=>({t:(key:string)=>key.split('.').pop()}) }));
vi.mock('@/api/memoryApi',()=>({manageStudyRecords:vi.fn()}));
const manage = vi.mocked(manageStudyRecords);
const item = {id:'claim_a',kind:'goal' as const,revision:2,expiresAt:null,content:'复习讲义',sources:[
  {id:'note_math',kind:'vfs' as const,page:12,offset:null},
]};
beforeEach(()=>{manage.mockReset();active.id='current';});
afterEach(cleanup);
it('opens on demand and requires a second action before withdrawal',async()=>{
  manage.mockResolvedValueOnce({items:[item],more:false,scope:'数学'}).mockResolvedValueOnce({items:[],more:false,scope:'数学'});
  render(<StudyRecords/>);
  expect(manage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('title'));
  expect(await screen.findByText('复习讲义')).toBeTruthy();
  expect(screen.getByText(/note_math/)).toBeTruthy();
  fireEvent.click(screen.getByText('withdraw'));
  expect(manage).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('withdraw'));
  await waitFor(()=>expect(manage).toHaveBeenLastCalledWith('current',0,{action:'withdraw',id:'claim_a',revision:2}));
  expect(await screen.findByText('empty')).toBeTruthy();
});
it('does not show stale text on conflict or offer to reuse withdrawn sources',async()=>{
  manage.mockResolvedValueOnce({items:[item],more:false,scope:'数学'}).mockRejectedValueOnce(new Error('stale'))
    .mockResolvedValueOnce({items:[{...item,content:null,sources:[]}],more:false,scope:'数学'});
  render(<StudyRecords/>);
  fireEvent.click(screen.getByText('title'));
  fireEvent.click(await screen.findByText('edit'));
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'更正'}});
  fireEvent.click(screen.getByText('save'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('复习讲义')).toBeNull();
  fireEvent.click(screen.getByText('refresh'));
  expect(await screen.findByText('review')).toBeTruthy();
  expect(screen.queryByText('edit')).toBeNull();
});
