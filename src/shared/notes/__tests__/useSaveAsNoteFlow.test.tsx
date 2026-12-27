/**
 * 「保存为笔记」目录选择流程的行为契约。
 *
 * 锁住四件事：
 * 1. start() 只是打开目录选择器，用户没确认前不写盘
 * 2. 确认后才带着 folderId 落库，取消则整单丢弃
 * 3. 窄屏走 inline 全屏子屏，不用桌面 Dialog
 * 4. inline 分支对统一顶栏通道隔离（Provider value={null}）：即使外层存在
 *    宿主（learning-hub 移动分支），FolderPickerDialog 也视为无宿主，
 *    保持自绘返回行、不向宿主 setSubviewChrome（Wave2-C R6 08-chrome §A）；
 *    桌面 Dialog 分支不隔离
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';

const saveTextAsNoteAndNotify = vi.fn();
const appendTextToNoteAndNotify = vi.fn();
const dstuList = vi.fn();
const listStudySpaceProfiles = vi.fn();
const getMemoryConfig = vi.fn();
const getBreadcrumbs = vi.fn();
let isSmallScreen = false;

vi.mock('../saveTextAsNote', () => ({
  saveTextAsNoteAndNotify: (...args: unknown[]) => saveTextAsNoteAndNotify(...args),
}));

vi.mock('../appendTextToNote', () => ({
  appendTextToNoteAndNotify: (...args: unknown[]) => appendTextToNoteAndNotify(...args),
}));

vi.mock('@/dstu', () => ({
  dstu: { list: (...args: unknown[]) => dstuList(...args) },
  folderApi: { getBreadcrumbs: (id: string) => getBreadcrumbs(id) },
}));

vi.mock('@/shared/study-space/studySpaceApi', () => ({ listStudySpaceProfiles: () => listStudySpaceProfiles() }));
vi.mock('@/api/memoryApi', () => ({ getMemoryConfig: () => getMemoryConfig() }));

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen }),
  // 追加步骤的桌面 DsDialog 读取（窄屏走 inline 子屏，不经 DsDialog）
  useIsMobile: () => false,
}));

// mock 与真组件同构地消费统一顶栏通道（真实 useMobileSubviewChrome + screen:'center'），
// 用于断言 inline 分支的 Provider value={null} 隔离确实让它看不到外层宿主
vi.mock('@/features/learning-hub/components/finder/FolderPickerDialog', async () => {
  const { useMobileSubviewChrome } = await import('@/components/layout');
  const FolderPickerDialog: React.FC<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onConfirm: (folderId: string | null) => void;
    title: string;
    inline?: boolean;
    footerStart?: React.ReactNode;
  }> = ({ open, onOpenChange, onConfirm, title, inline, footerStart }) => {
    const hosted = useMobileSubviewChrome(
      { title, onBack: () => onOpenChange(false), screen: 'center' },
      Boolean(inline && open),
    );
    if (!open) return null;
    return (
      <div
        data-testid="folder-picker"
        data-inline={inline ? 'true' : 'false'}
        data-hosted={hosted ? 'true' : 'false'}
      >
        <span>{title}</span>
        <button onClick={() => onConfirm('folder-7')}>confirm</button>
        <button onClick={() => onOpenChange(false)}>cancel</button>
        {footerStart}
      </div>
    );
  };
  return { FolderPickerDialog };
});

import { MobileSubviewChromeProvider } from '@/components/layout';
import { useSaveAsNoteFlow, SaveAsNoteFolderPicker, type SaveAsNoteRequest } from '../useSaveAsNoteFlow';

let start: (request: SaveAsNoteRequest) => void;

const Host: React.FC = () => {
  const flow = useSaveAsNoteFlow({ openSource: 'pdf-selection' });
  start = flow.start;
  return (
    <>
      <span data-testid="saving">{String(flow.isSaving)}</span>
      <SaveAsNoteFolderPicker {...flow.pickerProps} />
    </>
  );
};

beforeEach(() => {
  cleanup();
  isSmallScreen = false;
  saveTextAsNoteAndNotify.mockReset();
  saveTextAsNoteAndNotify.mockResolvedValue({ ok: true, noteId: 'note-1', title: '标题' });
  appendTextToNoteAndNotify.mockReset();
  appendTextToNoteAndNotify.mockResolvedValue({ ok: true, noteId: 'note-5', title: '函数专题' });
  dstuList.mockReset();
  listStudySpaceProfiles.mockReset().mockResolvedValue([]);
  getMemoryConfig.mockReset().mockResolvedValue({ memoryRootFolderId: null, memoryRootFolderTitle: null });
  getBreadcrumbs.mockReset().mockResolvedValue({ ok: true, value: [{ id: 'mem', name: '记忆' }] });
  dstuList.mockResolvedValue({
    ok: true,
    value: [
      { id: 'note-5', name: '函数专题', path: '/高考复习/note-5', type: 'note', createdAt: 1, updatedAt: 2000 },
      { id: 'note-6', name: '导数', path: '/note-6', type: 'note', createdAt: 1, updatedAt: 1000 },
    ],
  });
});

describe('useSaveAsNoteFlow', () => {
  it('keeps the picker closed until a save starts', () => {
    render(<Host />);
    expect(screen.queryByTestId('folder-picker')).toBeNull();
  });

  it('ignores blank content instead of opening an empty picker', () => {
    render(<Host />);
    act(() => start({ content: '   \n' }));
    expect(screen.queryByTestId('folder-picker')).toBeNull();
  });

  it('opens the picker without writing anything yet', () => {
    render(<Host />);
    act(() => start({ content: '划选的正文' }));
    expect(screen.getByTestId('folder-picker')).toBeTruthy();
    expect(saveTextAsNoteAndNotify).not.toHaveBeenCalled();
  });

  it('saves into the confirmed folder and closes the picker', async () => {
    render(<Host />);
    act(() => start({ content: '划选的正文', title: '标题', tags: ['tag'] }));
    await act(async () => {
      screen.getByText('confirm').click();
    });

    expect(saveTextAsNoteAndNotify).toHaveBeenCalledWith(
      { content: '划选的正文', title: '标题', tags: ['tag'], folderId: 'folder-7' },
      { openSource: 'pdf-selection' },
    );
    expect(screen.queryByTestId('folder-picker')).toBeNull();
  });

  it('drops the request when the picker is dismissed', () => {
    render(<Host />);
    act(() => start({ content: '划选的正文' }));
    act(() => {
      screen.getByText('cancel').click();
    });
    expect(screen.queryByTestId('folder-picker')).toBeNull();
    expect(saveTextAsNoteAndNotify).not.toHaveBeenCalled();
  });

  it('uses the inline full-screen picker on small screens', () => {
    isSmallScreen = true;
    render(<Host />);
    act(() => start({ content: '划选的正文' }));
    expect(screen.getByTestId('folder-picker').getAttribute('data-inline')).toBe('true');
  });

  it('isolates the inline picker from an outer subview-chrome host: self-drawn header, no setSubviewChrome', () => {
    // 复现 R6 §A：小屏 learning-hub 内 PDF 划词「保存为笔记」，picker 树上
    // 存在 LearningHubPage 的 chrome 宿主。隔离层必须让 FolderPickerDialog
    // 视为无宿主（hosted=false → 自绘返回行），且完全不向宿主推 chrome。
    isSmallScreen = true;
    const setSubviewChrome = vi.fn();
    render(
      <MobileSubviewChromeProvider value={{ setSubviewChrome }}>
        <Host />
      </MobileSubviewChromeProvider>,
    );
    act(() => start({ content: '划选的正文' }));

    const picker = screen.getByTestId('folder-picker');
    expect(picker.getAttribute('data-inline')).toBe('true');
    expect(picker.getAttribute('data-hosted')).toBe('false');
    expect(setSubviewChrome).not.toHaveBeenCalled();
  });

  it('does not isolate the desktop dialog branch from a subview-chrome host', () => {
    // 锁「桌面 Dialog 分支不要包」：非 inline 时 FolderPickerDialog 仍能
    // 看到外层宿主（中屏「移动到…」真接管场景依赖 hosted=true 语义）。
    isSmallScreen = false;
    const setSubviewChrome = vi.fn();
    render(
      <MobileSubviewChromeProvider value={{ setSubviewChrome }}>
        <Host />
      </MobileSubviewChromeProvider>,
    );
    act(() => start({ content: '划选的正文' }));

    const picker = screen.getByTestId('folder-picker');
    expect(picker.getAttribute('data-inline')).toBe('false');
    expect(picker.getAttribute('data-hosted')).toBe('true');
  });
});

describe('useSaveAsNoteFlow — append to an existing note', () => {
  const openAppendStep = async () => {
    await act(async () => {
      screen.getByText('追加到已有笔记').click();
    });
  };

  it('offers append as an explicit choice; create stays the default step', () => {
    render(<Host />);
    act(() => start({ content: '划选的正文' }));
    expect(screen.getByTestId('folder-picker')).toBeTruthy();
    expect(screen.queryByTestId('append-note-picker')).toBeNull();
    expect(screen.getByText('追加到已有笔记')).toBeTruthy();
  });

  it('lists notes recent-first through dstu.list and appends to the chosen one', async () => {
    render(<Host />);
    const origin = { kind: 'resource' as const, resourceId: 'tb_1', page: 3 };
    act(() => start({ content: '> 来源行\n\n摘录', title: '标题', origin }));
    await openAppendStep();

    expect(screen.queryByTestId('folder-picker')).toBeNull();
    expect(dstuList).toHaveBeenCalledWith('/', expect.objectContaining({
      typeFilter: 'note',
      sortBy: 'updatedAt',
      sortOrder: 'desc',
    }));
    const option = await screen.findByText('函数专题');
    await act(async () => {
      option.click();
    });
    await act(async () => {
      screen.getByText('追加').click();
    });

    expect(appendTextToNoteAndNotify).toHaveBeenCalledWith(
      { noteId: 'note-5', content: '> 来源行\n\n摘录', origin, title: '标题' },
      { openSource: 'pdf-selection' },
    );
    expect(saveTextAsNoteAndNotify).not.toHaveBeenCalled();
    expect(screen.queryByTestId('append-note-picker')).toBeNull();
  });

  it.each([false, true])('distinguishes notes with the same title, date and trailing folders before append (inline=%s)', async inline => {
    isSmallScreen = inline;
    const prefix = '概率论与数理统计/研究生课程/秋季学期';
    const suffix = '课后练习/单元测验/期末复习/易错题汇总';
    dstuList.mockResolvedValue({
      ok: true,
      value: ['甲班', '乙班'].map((folder, i) => ({
        id: 'note_' + i, type: 'note', updatedAt: 2000, name: '错题整理',
        path: '/' + prefix + '/' + folder + '/' + suffix + '/note_' + i,
      })),
    });
    render(<Host />);
    act(() => start({ content: '课堂摘录' }));
    await openAppendStep();

    const [first, second] = await screen.findAllByRole('option');
    expect(first).toHaveAccessibleName(/概率论与数理统计.*甲班.*易错题汇总/);
    expect(second).toHaveAccessibleName(/概率论与数理统计.*乙班.*易错题汇总/);
    fireEvent.keyDown(first, { key: ' ' });
    expect(screen.getByRole('status')).toHaveTextContent('甲班');
    const summary = screen.getByRole('status').querySelector('summary')!;
    fireEvent.click(summary);
    expect(summary.parentElement).toHaveAttribute('open');
    expect(summary.parentElement).toHaveTextContent('秋季学期 / 甲班 / 课后练习');
    fireEvent.click(second);
    expect(screen.getByRole('status').querySelector('details')).not.toHaveAttribute('open');
    expect(screen.getByRole('status')).toHaveTextContent('乙班');
    expect(screen.getByRole('status')).not.toHaveTextContent('甲班');
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(second, { key: 'Enter' }); });
    expect(appendTextToNoteAndNotify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ noteId: 'note_1', content: '课堂摘录' }),
      { openSource: 'pdf-selection' },
    );
  });

  it('distinguishes same-folder namesakes in the row, accessible name and confirmation', async () => {
    isSmallScreen = true;
    const value = ['note_oneABCD', 'note_twoABCD', 'note_timeZZZZ', 'note_tagYYYY'].map((id, i) => ({
      id, type: 'note', name: '错题整理', path: '/高考复习/' + id,
      updatedAt: new Date(2026, 3, 1, 14, i === 2 ? 25 : 5).getTime(),
      metadata: { tags: i === 3 ? ['积分'] : [] },
    }));
    dstuList.mockResolvedValue({ ok: true, value });
    render(<Host />);
    act(() => start({ content: '课堂摘录' }));
    await openAppendStep();

    const first = screen.getByRole('option', { name: /错题整理.*#ABCD·1.*高考复习/ });
    const second = screen.getByRole('option', { name: /错题整理.*#ABCD·2.*高考复习/ });
    expect(screen.getByRole('option', { name: /14:25/ })).not.toHaveTextContent('ZZZZ');
    expect(screen.getByRole('option', { name: /积分/ })).not.toHaveTextContent('YYYY');
    expect(second).not.toHaveTextContent('note_two');
    fireEvent.keyDown(first, { key: ' ' });
    expect(screen.getByRole('status')).toHaveTextContent('#ABCD·1');
    fireEvent.keyDown(second, { key: 'Enter' });
    expect(screen.getByRole('status').querySelector('summary')).toHaveAccessibleName(/#ABCD·2.*高考复习/);
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(second, { key: 'Enter' }); });
    expect(appendTextToNoteAndNotify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ noteId: 'note_twoABCD', content: '课堂摘录' }),
      { openSource: 'pdf-selection' },
    );
  });

  it('rechecks bound memory on confirm after a space change without retargeting the excerpt', async () => {
    const value = ['甲班', '乙班'].map((name, i) => ({
      id: 'note_' + i, type: 'note', name: '错题整理', path: '/' + name + '/资料/错题/note_' + i, updatedAt: 2000,
    }));
    dstuList.mockResolvedValue({ ok: true, value });
    render(<Host />);
    act(() => start({ content: '课堂摘录' }));
    await openAppendStep();
    fireEvent.click(screen.getByRole('option', { name: /乙班/ }));
    listStudySpaceProfiles.mockResolvedValue([{ memoryFolderId: 'bound' }, {}, { memoryFolderId: 'bound' }]);
    getBreadcrumbs.mockResolvedValue({
      ok: true, value: [{ id: 'b', name: '乙班' }, { id: 'bound', name: '资料' }],
    });
    act(() => { window.dispatchEvent(new CustomEvent('study-space:changed')); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '追加' })); });
    expect(getBreadcrumbs).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('option', { name: /乙班/ })).toBeNull();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    const only = screen.getByRole('option', { name: /甲班/ });
    expect(only).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
    fireEvent.click(only);
    await act(async () => { fireEvent.keyDown(only, { key: 'Enter' }); });
    expect(appendTextToNoteAndNotify.mock.calls[0][0]).toMatchObject({ noteId: 'note_0', content: '课堂摘录' });
  });

  it.each(['moved', 'renamed', 'replaced'])('requires a new choice for a silently %s target', async change => {
    const note = { id: 'note_a', type: 'note', name: '复习', path: '甲班/资料/note_a' };
    const next = change === 'moved' ? { ...note, path: '乙班/资料/note_a' }
      : change === 'renamed' ? { ...note, name: '新名称' }
        : { ...note, id: 'note_b', path: '甲班/资料/note_b' };
    dstuList.mockResolvedValueOnce({ ok: true, value: [note] }).mockResolvedValue({ ok: true, value: [next] });
    render(<Host />);
    act(() => start({ content: '移动期间保留原文' }));
    await openAppendStep();
    await act(async () => { fireEvent.doubleClick(screen.getByRole('option')); });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('option')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('button', { name: '追加' })).toBeDisabled();
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
    await act(async () => { fireEvent.doubleClick(screen.getByRole('option')); });
    expect(appendTextToNoteAndNotify.mock.calls[0][0]).toMatchObject({ noteId: next.id, content: '移动期间保留原文' });
  });

  it.each(['query', 'back'])('discards a late confirmation after changing the %s', async change => {
    const note = { id: 'note_a', type: 'note', name: '复习', path: '甲班/资料/note_a' };
    let finish!: () => void;
    dstuList.mockResolvedValueOnce({ ok: true, value: [note] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, value: [note] }); }));
    render(<Host />);
    act(() => start({ content: '不应写出' }));
    await openAppendStep();
    fireEvent.doubleClick(screen.getByRole('option'));
    expect(screen.getByRole('button', { name: '追加' })).toBeDisabled();
    if (change === 'query') fireEvent.change(screen.getByRole('searchbox'), { target: { value: '新查询' } });
    else fireEvent.click(screen.getByRole('button', { name: '改为新建笔记' }));
    await act(async () => { finish(); });
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
    expect(screen.queryByRole('option', { name: /甲班/ })).toBeNull();
  });

  it('ignores composition and key repeat before accepting an explicit append', async () => {
    isSmallScreen = true;
    render(<Host />);
    act(() => start({ content: '课堂摘录' }));
    await openAppendStep();
    const [first, second] = await screen.findAllByRole('option');
    const input = screen.getByRole('searchbox');
    fireEvent.keyDown(first, { key: ' ', isComposing: true });
    expect(first).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(second, { key: 'Enter' });
    expect(second).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(second, { key: 'Enter', repeat: true });
    fireEvent.keyDown(second, { key: 'Enter', keyCode: 229 });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '新搜索' } });
    expect(screen.queryByRole('option')).toBeNull();
    expect(screen.getByRole('button', { name: '追加' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
  });

  it('blocks append until memory folders can be checked, then retries the same search', async () => {
    getMemoryConfig.mockRejectedValueOnce(new Error('config unavailable'))
      .mockResolvedValue({ memoryRootFolderId: 'mem', memoryRootFolderTitle: '记忆' });
    dstuList.mockResolvedValue({
      ok: true,
      value: ['记忆/note_memory', '/记忆/个人/note_private', '课程/__system__/note_hidden', '课堂/note_ok']
        .map(path => ({ type: 'note', name: '练习笔记', id: path.split('/').pop(), path })),
    });
    render(<Host />);
    act(() => start({ content: '课堂摘录' }));
    await openAppendStep();
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取记忆目录配置');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByRole('button', { name: '追加' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    const option = await screen.findByRole('option');
    expect(option).toHaveAttribute('data-note-id', 'note_ok');
    expect(dstuList.mock.calls[1]).toEqual(dstuList.mock.calls[0]);
    await act(async () => { fireEvent.doubleClick(option); });
    expect(appendTextToNoteAndNotify).toHaveBeenCalledTimes(1);
    expect(appendTextToNoteAndNotify.mock.calls[0][0].noteId).toBe('note_ok');
  });

  it('keeps looking for matches when memory notes fill the first page', async () => {
    getMemoryConfig.mockResolvedValue({ memoryRootFolderId: 'mem', memoryRootFolderTitle: '记忆' });
    const hidden = Array.from({ length: 51 }, (_, index) => ({
      id: 'mem-' + index, type: 'note', name: '复习', path: '/记忆/note_' + index,
    }));
    const results = [...hidden, { id: 'visible', type: 'note', name: '复习清单', path: '/课程/visible' }];
    dstuList.mockImplementation(async (_path, { offset, limit }) => ({
      ok: true, value: results.slice(offset, offset + limit),
    }));
    render(<Host />);
    act(() => start({ content: '原文' }));
    await openAppendStep();
    expect(await screen.findByRole('option')).toHaveAttribute('data-note-id', 'visible');
    expect(dstuList.mock.calls.map(([, options]) => options.offset)).toEqual([0, 50]);
  });

  it('refreshes invalid targets on failure and keeps the same excerpt for the next choice', async () => {
    appendTextToNoteAndNotify.mockImplementationOnce(async () => {
      // The target becomes unavailable after the confirmation read, during the write.
      dstuList.mockResolvedValue({ ok: true, value: [{ id: 'other', type: 'note', name: '新选择', path: '/other' }] });
      return { ok: false, error: '已移入记忆目录' };
    });
    render(<Host />);
    act(() => start({ content: '原文' }));
    await openAppendStep();
    fireEvent.click(await screen.findByText('函数专题'));
    fireEvent.click(screen.getByRole('button', { name: '追加' }));
    const other = await screen.findByRole('option', { name: /新选择/ });
    expect(screen.queryByText('函数专题')).toBeNull();
    expect(screen.getByRole('button', { name: '追加' })).toBeDisabled();
    await act(async () => { fireEvent.doubleClick(other); });
    expect(appendTextToNoteAndNotify.mock.calls[1][0]).toMatchObject({ noteId: 'other', content: '原文' });
  });

  it('resolves a nested memory root before allowing ordinary notes under a namesake', async () => {
    getMemoryConfig.mockResolvedValue({ memoryRootFolderId: 'mem', memoryRootFolderTitle: '记忆' });
    getBreadcrumbs.mockResolvedValueOnce({ ok: false }).mockResolvedValue({
      ok: true, value: [{ id: 'work', name: '工作' }, { id: 'mem', name: '记忆' }],
    });
    dstuList.mockResolvedValue({
      ok: true,
      value: ['/工作/记忆/个人/note_private', '课程/记忆/note_lesson'].map(path =>
        ({ type: 'note', name: '练习笔记', id: path.split('/').pop(), path })),
    });
    render(<Host />);
    act(() => start({ content: '课堂摘录' }));
    await openAppendStep();
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取记忆目录配置');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('option')).toHaveAttribute('data-note-id', 'note_lesson');
    expect(getBreadcrumbs).toHaveBeenCalledWith('mem');
  });

  it('can go back to the create step without writing', async () => {
    render(<Host />);
    act(() => start({ content: '划选的正文' }));
    await openAppendStep();
    await act(async () => {
      screen.getByText('改为新建笔记').click();
    });
    expect(screen.getByTestId('folder-picker')).toBeTruthy();
    expect(appendTextToNoteAndNotify).not.toHaveBeenCalled();
  });

  it('reopening starts from the create step again', async () => {
    render(<Host />);
    act(() => start({ content: '划选的正文' }));
    await openAppendStep();
    await act(async () => {
      screen.getByText('取消').click();
    });
    expect(screen.queryByTestId('append-note-picker')).toBeNull();
    act(() => start({ content: '另一段' }));
    expect(screen.getByTestId('folder-picker')).toBeTruthy();
  });

  it('renders the append step as an isolated inline full screen on small screens', async () => {
    isSmallScreen = true;
    const setSubviewChrome = vi.fn();
    render(
      <MobileSubviewChromeProvider value={{ setSubviewChrome }}>
        <Host />
      </MobileSubviewChromeProvider>,
    );
    act(() => start({ content: '划选的正文' }));
    await openAppendStep();
    const picker = screen.getByTestId('append-note-picker');
    expect(picker.getAttribute('data-inline')).toBe('true');
    expect(picker.parentElement?.className).toContain('fixed inset-0');
    expect(setSubviewChrome).not.toHaveBeenCalled();
  });
});
