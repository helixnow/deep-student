import React from 'react';
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BACK_PRIORITY, handleAndroidBack, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { NotesEditorHeader, type NoteBreadcrumbItem, type NoteTitleSaveHandle } from '../NotesEditorHeader';
import { NOTE_TAG_MAX_CHARS, NOTE_TAGS_MAX_COUNT } from '../../noteInputLimits';

const mockAppearance = vi.hoisted(() => ({
  value: { preset: 'standard' as const, icon: '', smallText: false, fullWidth: false, font: 'default' as const },
  loading: false,
  saving: false,
  error: null as 'load' | 'save' | null,
  update: vi.fn(async () => true),
  reload: vi.fn(async () => {}),
}));

const mockNotify = vi.hoisted(() => vi.fn());

vi.mock('@phosphor-icons/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@phosphor-icons/react')>();
  return {
    ...actual,
    Smiley: (props: React.ComponentProps<typeof actual.Smiley>) => (
      <actual.Smiley data-testid="phosphor-smiley" {...props} />
    ),
    SlidersHorizontal: (props: React.ComponentProps<typeof actual.SlidersHorizontal>) => (
      <actual.SlidersHorizontal data-testid="phosphor-sliders" {...props} />
    ),
  };
});

vi.mock('../../noteAppearance', () => ({
  NOTE_APPEARANCE_PRESETS: ['standard', 'compact', 'wide'],
  NOTE_APPEARANCE_ICONS: ['', 'file-text', 'book-open', 'lightbulb', 'flask', 'pencil-simple'],
  NOTE_ICON_GROUPS: [],
  ALL_NOTE_ICONS: ['file-text', 'book-open', 'lightbulb'],
  renderNoteIcon: (icon: string) => (icon ? <svg data-testid={`note-icon-${icon}`} /> : null),
  hasLoadedNoteAppearance: () => true,
  useNoteAppearance: () => mockAppearance,
  useNoteIcon: () => mockAppearance.value.icon,
}));

const mockTagSuggestions = vi.hoisted(() => ({
  suggestions: [] as string[],
}));

vi.mock('../../hooks/useTagSuggestions', () => ({
  useTagSuggestions: () => ({
    suggestions: mockTagSuggestions.suggestions,
    isLoading: false,
    highlightIndex: -1,
    highlighted: null,
    moveHighlight: vi.fn(() => false),
    setHighlightIndex: vi.fn(),
  }),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mockNotify,
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | { defaultValue?: string; max?: number }) => {
      if (typeof opts === 'string') return opts;
      if (opts?.defaultValue) {
        return opts.max !== undefined
          ? opts.defaultValue.replace('{{max}}', String(opts.max))
          : opts.defaultValue;
      }
      return key;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

describe('NotesEditorHeader — DSTU breadcrumbs, Smiley affordance, title & tags', () => {
  beforeEach(() => {
    mockAppearance.value = {
      preset: 'standard',
      icon: '',
      smallText: false,
      fullWidth: false,
      font: 'default',
    };
    mockAppearance.loading = false;
    mockAppearance.saving = false;
    mockAppearance.error = null;
    mockAppearance.update.mockClear();
    mockAppearance.reload.mockClear();
    mockNotify.mockClear();
    mockTagSuggestions.suggestions = [];
  });

  it.each([
    { strict: false, commit: 'blur' },
    { strict: true, commit: 'blur' },
    { strict: true, commit: 'unmount' },
  ])('keeps a first edit through a remote rename until $commit (strict: $strict)', async ({ strict, commit }) => {
    const rename = vi.fn(async () => {});
    const Wrapper = strict ? React.StrictMode : React.Fragment;
    function Editor({ title }: { title: string }) {
      const entered = React.useRef(false);
      React.useLayoutEffect(() => {
        if (entered.current) return;
        entered.current = true;
        const input = screen.getByRole('textbox');
        input.dispatchEvent(createEvent.input(input, { target: { value: 'Local' } }));
      }, []);
      return <NotesEditorHeader noteId="first-edit" initialTitle={title} lastSaved={null} onTitleChange={rename} />;
    }

    const editor = (title: string) => <Wrapper><Editor title={title} /></Wrapper>;
    const { rerender, unmount } = render(editor('Original'));
    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('Local');
    expect(rename).not.toHaveBeenCalled();
    rerender(editor('Remote'));
    expect(input).toHaveValue('Local');
    expect(rename).not.toHaveBeenCalled();
    if (commit === 'blur') {
      await act(async () => { fireEvent.blur(input); });
      expect(rename).toHaveBeenCalledExactlyOnceWith('Local');
    }
    unmount();
    expect(rename).toHaveBeenCalledExactlyOnceWith('Local');
  });

  it('keeps newer text and focus while keyboard save waits for the original rename', async () => {
    const handle = React.createRef<NoteTitleSaveHandle>();
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { finish = resolve; });
    const rename = vi.fn(async (_value: string) => slow);
    render(<NotesEditorHeader noteId="title-save-race" titleSaveRef={handle} initialTitle="A" lastSaved={null} onTitleChange={rename} />);
    const title = screen.getByRole('textbox');
    act(() => title.focus());
    fireEvent.change(title, { target: { value: 'B' } });
    expect(handle.current!.pending()).toBe(true);
    const saving = handle.current!.flush();
    await waitFor(() => expect(rename).toHaveBeenCalledWith('B'));
    fireEvent.change(title, { target: { value: 'C' } });
    await act(async () => { finish(); await saving; });
    expect(title).toHaveValue('C');
    expect(title).toHaveFocus();
    expect(handle.current!.pending()).toBe(true);
    await act(async () => { await handle.current!.flush(); });
    expect(rename.mock.calls).toEqual([['B'], ['C']]);
    expect(handle.current!.pending()).toBe(false);
  });

  it('propagates rename failure to keyboard save and keeps the title available for retry', async () => {
    const handle = React.createRef<NoteTitleSaveHandle>();
    const rename = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'));
    render(<NotesEditorHeader noteId="title-retry" titleSaveRef={handle} initialTitle="A" lastSaved={null} onTitleChange={rename} />);
    const title = screen.getByRole('textbox');
    act(() => title.focus());
    fireEvent.change(title, { target: { value: 'B' } });
    await expect(handle.current!.flush()).rejects.toThrow('offline');
    expect(title).toHaveValue('B');
    expect(handle.current!.pending()).toBe(true);
    await act(async () => { await handle.current!.flush(); });
    expect(handle.current!.pending()).toBe(false);
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it('leaves an existing title caret alone on the first editor-ready frame', async () => {
    render(<NotesEditorHeader noteId="fresh" autoFocusTitle initialTitle="Untitled" lastSaved={null} />);
    const input = screen.getByRole('textbox', { name: 'notes:header.documentTitle' }) as HTMLTextAreaElement;
    input.focus();
    fireEvent.change(input, { target: { value: '课堂' } });
    input.setSelectionRange(1, 1);
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 1]);
  });

  it('focuses and selects an untouched new title after editor readiness in Strict Mode', async () => {
    render(<React.StrictMode><NotesEditorHeader noteId="fresh" autoFocusTitle initialTitle="Untitled" lastSaved={null} /></React.StrictMode>);
    const input = screen.getByRole('textbox', { name: 'notes:header.documentTitle' }) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toHaveFocus());
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  });

  it('does not suppress a later external rename after a title was only focused and blurred', () => {
    const onTitleChange = vi.fn();
    const header = (title: string) => (
      <NotesEditorHeader noteId="same" initialTitle={title} lastSaved={null} onTitleChange={onTitleChange} />
    );
    const { rerender } = render(header('基础'));
    const title = screen.getByRole('textbox');
    fireEvent.focus(title);
    fireEvent.blur(title);
    rerender(header('外部更新'));
    expect(title).toHaveValue('外部更新');
    expect(onTitleChange).not.toHaveBeenCalled();
  });

  it('keeps long tag lists accessible and resets their disclosure between documents', () => {
    const header = (noteId: string) => (
      <NotesEditorHeader noteId={noteId} initialTitle="Notes" lastSaved={null} readOnly
        tags={['春季', '物理', '高数', '假期']} />
    );
    const { rerender } = render(header('one'));
    const toggle = screen.getByRole('button', { name: 'notes:header.tags (4)' });
    const tags = screen.getByTestId('notes-editor-tags');
    expect(toggle).toHaveAttribute('aria-controls', tags.id);
    expect(tags).not.toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(tags).toBeVisible();
    expect(within(tags).queryByRole('button')).toBeNull();
    rerender(header('two'));
    expect(tags).not.toBeVisible();
  });

  it('keeps the first added tag in view and restores focus on Escape in a narrow editor', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(350);
    try {
      const save = vi.fn(async () => {});
      const header = (tags: string[]) => (
        <NotesEditorHeader noteId="one" initialTitle="Notes" lastSaved={null}
          tags={tags} onTagsChange={save} />
      );
      const { rerender } = render(header([]));
      const add = () => screen.getByRole('button', { name: 'notes:header.add_tags' });
      fireEvent.click(add());
      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: '线性代数' } });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(save).toHaveBeenCalledWith(['线性代数']);
      rerender(header(['线性代数']));
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(screen.getByTestId('notes-editor-tags')).toBeVisible();
      expect(add()).toHaveFocus();
      fireEvent.click(screen.getByRole('button', { name: 'notes:header.manage_tags (1)' }));
      expect(screen.getByTestId('notes-editor-tags')).not.toBeVisible();
    } finally {
      width.mockRestore();
    }
  });

  it('preserves access to all ancestors and tags in a narrow split editor', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(350);
    try {
      const navigate = vi.fn();
      render(<NotesEditorHeader noteId="n" initialTitle="Notes" lastSaved={null}
        onTagsChange={vi.fn()} tags={['高数']}
        breadcrumbs={[
          { id: 'top', type: 'folder', title: 'College' },
          { id: 'parent', type: 'folder', title: 'Math' },
          { id: 'n', type: 'note', title: 'Notes' },
        ]} onBreadcrumbClick={navigate} />);
      expect(screen.getByRole('button', { name: 'Math' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '展开中间路径' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'College' }));
      expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ id: 'top' }));
      fireEvent.click(screen.getByRole('button', { name: 'notes:header.manage_tags (1)' }));
      expect(screen.getByRole('button', { name: 'notes:header.remove_tag' })).toBeVisible();
    } finally {
      width.mockRestore();
    }
  });

  describe('DSTU breadcrumbs', () => {
    it('renders folders and current note with aria-current="page" and invokes onBreadcrumbClick', () => {
      const onBreadcrumbClick = vi.fn();
      const breadcrumbs: NoteBreadcrumbItem[] = [
        { id: 'folder-cs', title: 'Computer Science', type: 'folder' },
        { id: 'folder-algo', title: 'Algorithms & Data Structures', type: 'folder' },
        { id: 'note-dp', title: 'Dynamic Programming Notes', type: 'note' },
      ];

      const { container } = render(
        <NotesEditorHeader
          noteId="note-dp"
          initialTitle="Dynamic Programming Notes"
          lastSaved={null}
          tags={['CS']}
          breadcrumbs={breadcrumbs}
          onBreadcrumbClick={onBreadcrumbClick}
        />,
      );

      const header = container.querySelector('header');
      expect(header).toHaveClass('pt-5');

      const nav = screen.getByRole('navigation', { name: '笔记路径' });
      expect(nav).toBeInTheDocument();

      // Breadcrumbs sit above the document title and tags row
      const titleEl = screen.getByRole('textbox', { name: 'notes:header.documentTitle' });
      const tagsEl = screen.getByTestId('notes-editor-tags');
      expect(nav.compareDocumentPosition(titleEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(nav.compareDocumentPosition(tagsEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      const csButton = screen.getByRole('button', { name: 'Computer Science' });
      const algoButton = screen.getByRole('button', { name: 'Algorithms & Data Structures' });
      expect(csButton).toHaveAttribute('title', 'Computer Science');
      expect(algoButton).toHaveAttribute('title', 'Algorithms & Data Structures');

      const currentNote = within(nav).getByText('Dynamic Programming Notes').closest('[aria-current="page"]');
      expect(currentNote).not.toBeNull();
      expect(currentNote).toHaveAttribute('title', 'Dynamic Programming Notes');
      expect(currentNote).toHaveClass('sr-only');
      expect(nav.querySelectorAll('.notes-breadcrumb-sep')).toHaveLength(1);
      expect(within(nav).queryByRole('button', { name: 'Dynamic Programming Notes' })).toBeNull();

      fireEvent.click(csButton);
      expect(onBreadcrumbClick).toHaveBeenCalledTimes(1);
      expect(onBreadcrumbClick).toHaveBeenCalledWith(breadcrumbs[0]);

      fireEvent.click(algoButton);
      expect(onBreadcrumbClick).toHaveBeenCalledTimes(2);
      expect(onBreadcrumbClick).toHaveBeenLastCalledWith(breadcrumbs[1]);
    });

    it('renders every item as a clickable button when breadcrumbs is a parent-folder-only path', () => {
      const onBreadcrumbClick = vi.fn();
      const breadcrumbs: NoteBreadcrumbItem[] = [
        { id: 'f1', title: 'Semester 1', type: 'folder' },
        { id: 'f2', title: 'Physics', type: 'folder' },
      ];

      const { container } = render(
        <NotesEditorHeader
          noteId="note-1"
          initialTitle="Kinematics"
          lastSaved={null}
          breadcrumbs={breadcrumbs}
          onBreadcrumbClick={onBreadcrumbClick}
        />,
      );

      expect(container.querySelector('[aria-current="page"]')).toBeNull();

      const f1Btn = screen.getByRole('button', { name: 'Semester 1' });
      const f2Btn = screen.getByRole('button', { name: 'Physics' });

      fireEvent.click(f1Btn);
      fireEvent.click(f2Btn);
      expect(onBreadcrumbClick).toHaveBeenNthCalledWith(1, breadcrumbs[0]);
      expect(onBreadcrumbClick).toHaveBeenNthCalledWith(2, breadcrumbs[1]);
    });

    it('hides breadcrumb nav and keeps compact pt-5 spacing when breadcrumbs are omitted or empty', () => {
      const { container, rerender } = render(
        <NotesEditorHeader
          noteId="note-root"
          initialTitle="Root Note"
          lastSaved={null}
        />,
      );

      expect(screen.queryByRole('navigation')).toBeNull();
      expect(container.querySelector('header')).toHaveClass('pt-5');

      rerender(
        <NotesEditorHeader
          noteId="note-root"
          initialTitle="Root Note"
          lastSaved={null}
          breadcrumbs={[]}
        />,
      );

      expect(screen.queryByRole('navigation')).toBeNull();
      expect(container.querySelector('header')).toHaveClass('pt-5');
    });
  });

  describe('Smiley icon affordance', () => {
    it('renders Smiley icon (not SlidersHorizontal) for Add icon and Change icon affordances', () => {
      const { rerender } = render(
        <NotesEditorHeader
          noteId="note-icon"
          initialTitle="Untitled"
          lastSaved={null}
        />,
      );

      const trigger = screen.getByRole('button', { name: '页面图标' });
      expect(trigger).toHaveTextContent('添加图标');
      expect(trigger.querySelector('[data-testid="phosphor-smiley"]')).not.toBeNull();
      expect(trigger.querySelector('[data-testid="phosphor-sliders"]')).toBeNull();

      mockAppearance.value = { ...mockAppearance.value, icon: 'book-open' };
      rerender(
        <NotesEditorHeader
          noteId="note-icon"
          initialTitle="Untitled"
          lastSaved={null}
        />,
      );

      const updatedTrigger = screen.getByRole('button', { name: '页面图标' });
      expect(updatedTrigger).toHaveTextContent('更换图标');
      expect(updatedTrigger.querySelector('[data-testid="phosphor-smiley"]')).not.toBeNull();
      expect(updatedTrigger.querySelector('[data-testid="phosphor-sliders"]')).toBeNull();
    });
  });

  describe('title keyboard interactions and IME safety', () => {
    it('commits trimmed title on Enter and calls onExitToBody', async () => {
      const onTitleChange = vi.fn(async () => {});
      const onExitToBody = vi.fn();

      render(
        <NotesEditorHeader
          noteId="note-title"
          initialTitle="Old Title"
          lastSaved={null}
          onTitleChange={onTitleChange}
          onExitToBody={onExitToBody}
        />,
      );

      const title = screen.getByRole('textbox', { name: 'notes:header.documentTitle' });
      act(() => title.focus());
      fireEvent.change(title, { target: { value: '  New Title  ' } });
      fireEvent.keyDown(title, { key: 'Enter' });

      await waitFor(() => expect(onTitleChange).toHaveBeenCalledExactlyOnceWith('New Title'));
      expect(onExitToBody).toHaveBeenCalledTimes(1);
    });

    it('moves focus to body on ArrowDown only when caret is at the end of the title', async () => {
      const onTitleChange = vi.fn(async () => {});
      const onExitToBody = vi.fn();

      render(
        <NotesEditorHeader
          noteId="note-arrow"
          initialTitle="Hello"
          lastSaved={null}
          onTitleChange={onTitleChange}
          onExitToBody={onExitToBody}
        />,
      );

      const title = screen.getByRole('textbox', { name: 'notes:header.documentTitle' }) as HTMLTextAreaElement;
      act(() => title.focus());

      // Caret in the middle: should NOT exit to body
      title.setSelectionRange(2, 2);
      fireEvent.keyDown(title, { key: 'ArrowDown' });
      expect(onExitToBody).not.toHaveBeenCalled();

      // Caret at the end: should commit and exit to body
      fireEvent.change(title, { target: { value: 'Hello World' } });
      title.setSelectionRange(11, 11);
      fireEvent.keyDown(title, { key: 'ArrowDown' });

      await waitFor(() => expect(onTitleChange).toHaveBeenCalledExactlyOnceWith('Hello World'));
      expect(onExitToBody).toHaveBeenCalledTimes(1);
    });

    it('reverts unsaved title on Escape without calling onTitleChange', () => {
      const onTitleChange = vi.fn(async () => {});

      render(
        <NotesEditorHeader
          noteId="note-esc"
          initialTitle="Original Title"
          lastSaved={null}
          onTitleChange={onTitleChange}
        />,
      );

      const title = screen.getByRole('textbox', { name: 'notes:header.documentTitle' });
      act(() => title.focus());
      fireEvent.change(title, { target: { value: 'Draft Title' } });
      expect(title).toHaveValue('Draft Title');

      fireEvent.keyDown(title, { key: 'Escape' });
      expect(title).toHaveValue('Original Title');
      expect(onTitleChange).not.toHaveBeenCalled();
    });

    it.each([{ isComposing: true }, { keyCode: 229 }])(
      'ignores Enter, Escape, and ArrowDown during IME composition (%j)',
      (composition) => {
        const onTitleChange = vi.fn(async () => {});
        const onExitToBody = vi.fn();

        render(
          <NotesEditorHeader
            noteId="note-ime"
            initialTitle="Initial"
            lastSaved={null}
            onTitleChange={onTitleChange}
            onExitToBody={onExitToBody}
          />,
        );

        const title = screen.getByRole('textbox', { name: 'notes:header.documentTitle' }) as HTMLTextAreaElement;
        act(() => title.focus());
        fireEvent.change(title, { target: { value: '候选词' } });
        title.setSelectionRange(3, 3);

        for (const key of ['Enter', 'Escape', 'ArrowDown']) {
          fireEvent.keyDown(title, { key, ...composition });
        }

        expect(title).toHaveFocus();
        expect(title).toHaveValue('候选词');
        expect(onTitleChange).not.toHaveBeenCalled();
        expect(onExitToBody).not.toHaveBeenCalled();
      },
    );
  });

  describe('inline tag addition, validation, and removal', () => {
    it('adds a valid tag, ignores case-insensitive duplicates, and removes an existing tag', async () => {
      const onTagsChange = vi.fn(async () => {});

      const { rerender } = render(
        <NotesEditorHeader
          noteId="note-tags"
          initialTitle="Tagged Note"
          lastSaved={null}
          tags={['Math']}
          onTagsChange={onTagsChange}
        />,
      );

      // Open tag input
      fireEvent.click(screen.getByRole('button', { name: 'notes:header.add_tags' }));
      const input = screen.getByRole('combobox', { name: 'notes:header.add_tags' });

      // Duplicate (case-insensitive) should be ignored without calling onTagsChange
      fireEvent.change(input, { target: { value: 'math' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onTagsChange).not.toHaveBeenCalled();
      expect(input).toHaveValue('');

      // Add a valid new tag
      fireEvent.change(input, { target: { value: 'Physics' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(onTagsChange).toHaveBeenCalledWith(['Math', 'Physics']));

      // Rerender with updated tags and remove 'Math'
      rerender(
        <NotesEditorHeader
          noteId="note-tags"
          initialTitle="Tagged Note"
          lastSaved={null}
          tags={['Math', 'Physics']}
          onTagsChange={onTagsChange}
        />,
      );

      const removeButtons = screen.getAllByRole('button', { name: 'notes:header.remove_tag' });
      expect(removeButtons).toHaveLength(2);
      fireEvent.click(removeButtons[0]);
      await waitFor(() => expect(onTagsChange).toHaveBeenLastCalledWith(['Physics']));
    });

    it('validates tag length, control characters, and maximum tag count', () => {
      const onTagsChange = vi.fn(async () => {});

      const { rerender } = render(
        <NotesEditorHeader
          noteId="note-tag-validation"
          initialTitle="Validation"
          lastSaved={null}
          tags={[]}
          onTagsChange={onTagsChange}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'notes:header.add_tags' }));
      const input = screen.getByRole('combobox', { name: 'notes:header.add_tags' });

      // Too long
      fireEvent.change(input, { target: { value: 'a'.repeat(NOTE_TAG_MAX_CHARS + 1) } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.getByRole('alert')).toHaveTextContent(
        `Tags can be at most ${NOTE_TAG_MAX_CHARS} characters`,
      );
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(onTagsChange).not.toHaveBeenCalled();

      // Control characters
      fireEvent.change(input, { target: { value: 'bad\u0007tag' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.getByRole('alert')).toHaveTextContent("Tags can't contain control characters");
      expect(onTagsChange).not.toHaveBeenCalled();

      // Max count reached
      const maxTags = Array.from({ length: NOTE_TAGS_MAX_COUNT }, (_, i) => `tag-${i + 1}`);
      rerender(
        <NotesEditorHeader
          noteId="note-tag-validation"
          initialTitle="Validation"
          lastSaved={null}
          tags={maxTags}
          onTagsChange={onTagsChange}
        />,
      );

      fireEvent.change(input, { target: { value: 'one-more' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.getByRole('alert')).toHaveTextContent(
        `You can add up to ${NOTE_TAGS_MAX_COUNT} tags`,
      );
      expect(onTagsChange).not.toHaveBeenCalled();
    });

    it('dismisses tag suggestions popover on outside .ProseMirror pointerdown without swallowing editor event', async () => {
      mockTagSuggestions.suggestions = ['高数', '线性代数'];
      const onTagsChange = vi.fn(async () => {});

      render(
        <div>
          <NotesEditorHeader
            noteId="note-tag-outside"
            initialTitle="Outside Dismiss"
            lastSaved={null}
            tags={[]}
            onTagsChange={onTagsChange}
          />
          <div className="ProseMirror" data-testid="editor-surface" tabIndex={0} />
        </div>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'notes:header.add_tags' }));
      expect(screen.getByRole('listbox', { name: 'notes:header.suggestions' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('option', { name: '高数' }));
      await waitFor(() => expect(onTagsChange).toHaveBeenCalledWith(['高数']));

      // Suggestions remain open for multi-tag entry, then cleanly close on first .ProseMirror pointerdown
      expect(screen.getByRole('listbox', { name: 'notes:header.suggestions' })).toBeInTheDocument();
      const proseMirror = screen.getByTestId('editor-surface');
      const pointerDownEvent = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
      const notPrevented = proseMirror.dispatchEvent(pointerDownEvent);

      expect(notPrevented).toBe(true);
      expect(pointerDownEvent.defaultPrevented).toBe(false);
      await waitFor(() => {
        expect(screen.queryByRole('listbox', { name: 'notes:header.suggestions' })).toBeNull();
      });
    });

    it('registers Android back handler when tag input is open even with empty suggestions', () => {
      mockTagSuggestions.suggestions = [];
      const viewBack = vi.fn(() => true);
      const unregisterView = registerBackHandler(viewBack, BACK_PRIORITY.view);

      try {
        render(
          <NotesEditorHeader
            noteId="note-tag-back"
            initialTitle="Back Handler"
            lastSaved={null}
            tags={[]}
            onTagsChange={vi.fn()}
          />,
        );

        fireEvent.click(screen.getByRole('button', { name: 'notes:header.add_tags' }));
        expect(screen.getByRole('combobox', { name: 'notes:header.add_tags' })).toBeInTheDocument();
        expect(screen.queryByRole('listbox', { name: 'notes:header.suggestions' })).toBeNull();

        act(() => {
          expect(handleAndroidBack()).toBe(true);
        });
        expect(viewBack).not.toHaveBeenCalled();
        expect(screen.queryByRole('combobox', { name: 'notes:header.add_tags' })).toBeNull();
      } finally {
        unregisterView();
      }
    });
  });

  describe('P1-6 title rename storm guard, readOnly icon lock, and breadcrumb coarse hit target', () => {
    it('does not trigger onTitleChange after 120ms pause while typing, and commits on blur, note switch, or unmount', async () => {
      vi.useFakeTimers();
      const onTitleChange = vi.fn(async () => {});
      const onTitleDraftChange = vi.fn();

      try {
        const { rerender, unmount } = render(
          <NotesEditorHeader
            noteId="note-a"
            initialTitle="Lecture 1"
            lastSaved={null}
            onTitleChange={onTitleChange}
            onTitleDraftChange={onTitleDraftChange}
          />,
        );

        const title = screen.getByRole('textbox', { name: 'notes:header.documentTitle' });
        act(() => title.focus());
        fireEvent.change(title, { target: { value: 'Lecture 1 Draft' } });
        expect(onTitleDraftChange).toHaveBeenLastCalledWith('Lecture 1 Draft');

        act(() => {
          vi.advanceTimersByTime(1000);
        });
        expect(onTitleChange).not.toHaveBeenCalled();

        await act(async () => {
          fireEvent.blur(title);
        });
        expect(onTitleChange).toHaveBeenCalledTimes(1);
        expect(onTitleChange).toHaveBeenLastCalledWith('Lecture 1 Draft');

        act(() => title.focus());
        fireEvent.change(title, { target: { value: 'Lecture 1 Switched' } });
        expect(onTitleChange).toHaveBeenCalledTimes(1);

        rerender(
          <NotesEditorHeader
            noteId="note-b"
            initialTitle="Lecture 2"
            lastSaved={null}
            onTitleChange={onTitleChange}
            onTitleDraftChange={onTitleDraftChange}
          />,
        );
        expect(onTitleChange).toHaveBeenCalledTimes(2);
        expect(onTitleChange).toHaveBeenLastCalledWith('Lecture 1 Switched');

        const nextTitle = screen.getByRole('textbox', { name: 'notes:header.documentTitle' });
        act(() => nextTitle.focus());
        fireEvent.change(nextTitle, { target: { value: 'Lecture 2 Unmount Flush' } });
        expect(onTitleChange).toHaveBeenCalledTimes(2);

        unmount();
        expect(onTitleChange).toHaveBeenCalledTimes(3);
        expect(onTitleChange).toHaveBeenLastCalledWith('Lecture 2 Unmount Flush');
      } finally {
        vi.useRealTimers();
      }
    });

    it('hides Add/Change icon affordances and blocks icon mutation when readOnly is true', () => {
      mockAppearance.value = { ...mockAppearance.value, icon: 'book-open' };

      const { rerender } = render(
        <NotesEditorHeader
          noteId="note-ro"
          initialTitle="ReadOnly Note"
          lastSaved={null}
          readOnly
        />,
      );

      expect(screen.queryByText('添加图标')).toBeNull();
      expect(screen.queryByText('更换图标')).toBeNull();
      const iconDisplay = screen.getByTestId('note-icon-book-open').closest('button');
      if (iconDisplay) {
        expect(iconDisplay).toBeDisabled();
        fireEvent.click(iconDisplay);
      }
      expect(mockAppearance.update).not.toHaveBeenCalled();

      mockAppearance.value = { ...mockAppearance.value, icon: '' };
      rerender(
        <NotesEditorHeader
          noteId="note-ro"
          initialTitle="ReadOnly Note"
          lastSaved={null}
          readOnly
        />,
      );
      expect(screen.queryByRole('button', { name: '页面图标' })).toBeNull();
    });

    it('expands collapsed breadcrumb ellipsis hit target to >=44x44px on coarse pointers instead of 24x24px', () => {
      const breadcrumbs: NoteBreadcrumbItem[] = [
        { id: 'f1', title: 'Root', type: 'folder' },
        { id: 'f2', title: 'Hidden Folder 1', type: 'folder' },
        { id: 'f3', title: 'Hidden Folder 2', type: 'folder' },
        { id: 'f4', title: 'Parent', type: 'folder' },
        { id: 'n1', title: 'Leaf Note', type: 'note' },
      ];

      render(
        <NotesEditorHeader
          noteId="n1"
          initialTitle="Leaf Note"
          lastSaved={null}
          tags={['CS']}
          onTagsChange={vi.fn()}
          breadcrumbs={breadcrumbs}
          onBreadcrumbClick={vi.fn()}
        />,
      );

      const ellipsisBtn = screen.getByRole('button', { name: '展开中间路径' });
      expect(ellipsisBtn.className).not.toContain('[@media(pointer:coarse)]:h-6');
      expect(ellipsisBtn.className).not.toContain('[@media(pointer:coarse)]:w-6');
      expect(ellipsisBtn.className).toContain('relative');
      expect(ellipsisBtn.className).toContain('[@media(pointer:coarse)]:after:-inset-3.5');

      const removeTagBtn = screen.getByRole('button', { name: 'notes:header.remove_tag' });
      expect(removeTagBtn.className).not.toContain('[@media(pointer:coarse)]:h-6');
      expect(removeTagBtn.className).not.toContain('[@media(pointer:coarse)]:w-6');
      expect(removeTagBtn.className).toContain('[@media(pointer:coarse)]:after:-inset-3.5');
    });
  });
});
