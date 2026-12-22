import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { loadSelection } from '../../../context/messageSelections';
import { StudyScopeChip } from '../StudyScopeChip';

vi.mock('../../../context/messageSelections', () => ({ loadSelection: vi.fn() }));

it('previews each selected page independently and removes only the requested page', async () => {
  const remove = vi.fn();
  const pageTexts = new Map([[2, 'Abstract'], [5, 'Results']]);
  const view = render(<StudyScopeChip materials={[]} pageRefs={{ sourceId: 'book', sourceName: 'Report', pages: [2, 5], pageTexts }}
    onRemovePage={remove} route="model" recipients={['model']} authorityMode="ask" permissionPreset="cautious"
    attachments={[]} webSearchEnabled={false} ragEnabled={false} />);
  fireEvent.click(view.getByTestId('composer-study-scope'));
  const dialog = screen.getByRole('dialog');
  fireEvent.click(dialog.querySelectorAll('summary')[1]);
  expect(await within(dialog).findByText('Results')).toBeVisible();
  expect(within(dialog).queryByText('Abstract')).toBeNull();
  fireEvent.click(within(dialog).getAllByRole('button')[1]);
  expect(remove).toHaveBeenCalledExactlyOnceWith(5);
});

it('shows the saved excerpt only on demand and removes just that material', async () => {
  const onRemove = vi.fn();
  vi.mocked(loadSelection).mockResolvedValueOnce({
    source: { kind: 'document', locator: 'cells:C2:C6' }, text: '12 + 27 + 20 + 35 + 48',
  });
  render(<StudyScopeChip
    materials={[
      { resourceId: 'r1', hash: 'h1', typeId: 'selection', displayName: 'ferry.csv C2:C6' },
      { resourceId: 'r2', hash: 'h2', typeId: 'selection', displayName: 'ferry.csv C7' },
    ]}
    route="model" recipients={['model']} authorityMode="ask" permissionPreset="cautious"
    webSearchEnabled={false} ragEnabled={false} onRemoveSelection={onRemove}
    attachments={[{ id: 'img', name: 'p2.png', type: 'image', mimeType: 'image/png', size: 40, status: 'ready' }]}
  />);
  fireEvent.click(screen.getByTestId('composer-study-scope'));
  const details = within(screen.getByRole('dialog'));
  expect(details.getByText('p2.png')).toBeVisible();
  expect(loadSelection).not.toHaveBeenCalled();
  fireEvent.click(details.getByText(/ferry.csv C2:C6/));
  expect(await details.findByText('12 + 27 + 20 + 35 + 48')).toBeVisible();
  expect(loadSelection).toHaveBeenCalledExactlyOnceWith({ resourceId: 'r1', hash: 'h1' });
  const row = details.getByText(/ferry.csv C2:C6/).closest('details')!.parentElement!;
  fireEvent.click(row.querySelector('button[aria-label]')!);
  expect(onRemove).toHaveBeenCalledExactlyOnceWith('r1');
});

it('previews and adjusts a screenshot in the same scope without opening a second dialog', async () => {
  const remove = vi.fn();
  const change = vi.fn();
  const image = 'data:image/png;base64,cG5n';
  render(<StudyScopeChip materials={[]} route="model" recipients={['model']} authorityMode="ask" permissionPreset="cautious"
    webSearchEnabled={false} ragEnabled={false} onRemoveAttachment={remove} onInjectModesChange={change}
    attachments={[{ id: 'img', name: 'p2.png', type: 'image', mimeType: 'image/png', size: 40, status: 'ready',
      previewUrl: image, injectModes: { image: ['image'] } }]}
  />);
  fireEvent.click(screen.getByTestId('composer-study-scope'));
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByText('p2.png'));
  expect(await within(dialog).findByRole('img')).toHaveAttribute('src', image);
  fireEvent.click(within(dialog).getByRole('button', { pressed: false }));
  expect(change).toHaveBeenCalledWith('img', { image: expect.arrayContaining(['image', 'ocr']) });
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  fireEvent.click(dialog.querySelector('button[aria-label]')!);
  expect(remove).toHaveBeenCalledExactlyOnceWith('img');
});
