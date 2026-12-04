import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { AppSelect } from './AppSelect';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('AppSelect width class token matching', () => {
  it('does not treat max-w-full as w-full on the root wrapper and keeps width minWidth fallback', () => {
    const { container } = render(
      <AppSelect
        value="1"
        onValueChange={() => {}}
        options={[{ value: '1', label: '100%' }]}
        width={180}
        rootClassName="min-w-0 max-w-full"
        className="max-w-full bg-transparent"
      />,
    );

    const root = container.querySelector('.app-menu-root');
    expect(root).not.toBeNull();
    expect(root?.className.split(/\s+/)).not.toContain('w-full');

    const trigger = container.querySelector('button');
    expect(trigger?.style.minWidth).toBe('180px');
  });

  it('adds w-full to the root wrapper when className explicitly specifies w-full', () => {
    const { container } = render(
      <AppSelect
        value="1"
        onValueChange={() => {}}
        options={[{ value: '1', label: '100%' }]}
        width={180}
        className="w-full max-w-full"
      />,
    );

    const root = container.querySelector('.app-menu-root');
    expect(root?.className.split(/\s+/)).toContain('w-full');
  });
});
