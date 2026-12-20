import React, { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FinderQuickLook } from '../FinderQuickLook';

const item = {
  name: '练习', id: 'folder_1', path: '/练习', type: 'folder' as const,
  sourceId: 'folder_1', createdAt: 1, updatedAt: 1,
};

function Preview({ open }: { open: () => void }) {
  const [visible, setVisible] = useState(false);
  return (
    <>
      <button onClick={() => setVisible(true)}>预览文件</button>
      {visible && (
        <FinderQuickLook
          item={item}
          onClose={() => setVisible(false)}
          onOpen={() => { setVisible(false); open(); }}
        />
      )}
    </>
  );
}

describe('快速预览的焦点归属', () => {
  it('取消后回到来源，打开后不会把来源窗口重新置顶', () => {
    const open = vi.fn();
    render(<Preview open={open} />);
    const source = screen.getByRole('button', { name: '预览文件' });
    source.focus();
    fireEvent.click(source);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(source).toHaveFocus();
    expect(open).not.toHaveBeenCalled();

    fireEvent.click(source);
    const buttons = within(screen.getByRole('dialog')).getAllByRole('button');
    const launch = buttons[buttons.length - 1];
    launch.focus();
    fireEvent.click(launch);
    expect(open).toHaveBeenCalledOnce();
    expect(source).not.toHaveFocus();
  });
});
