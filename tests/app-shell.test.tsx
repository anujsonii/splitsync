import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { BottomNav } from '@/app/BottomNav';
import { SyncStatusBadge } from '@/app/SyncStatusBadge';
import { GroupsPage } from '@/features/groups/GroupsPage';

/**
 * A smoke test, not a UI snapshot. Its job is to prove the testing stack is
 * genuinely wired up — jsdom, the `@/` alias, Tailwind-free rendering, and
 * router context — so that later phases fail for real reasons.
 */
describe('app shell', () => {
  it('renders the groups screen with an accessible heading and empty state', async () => {
    render(<GroupsPage />, { wrapper: MemoryRouter });

    expect(screen.getByRole('heading', { level: 1, name: 'Groups' })).toBeInTheDocument();
    // The list starts as skeletons and resolves to the empty state once the
    // live query returns, so this has to wait rather than assert immediately.
    expect(
      await screen.findByRole('heading', { level: 2, name: 'No groups yet' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New group/ })).toBeEnabled();
  });

  it('shows loading skeletons before the local database answers', () => {
    render(<GroupsPage />, { wrapper: MemoryRouter });
    expect(screen.getByLabelText('Loading groups')).toBeInTheDocument();
  });

  it('exposes the bottom navigation as a labelled nav with one link per section', () => {
    render(<BottomNav />, { wrapper: MemoryRouter });

    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav).toBeInTheDocument();

    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['Groups', 'Activity', 'Account']);
  });

  it('marks the current section for assistive technology', () => {
    render(<BottomNav />, { wrapper: MemoryRouter });

    expect(screen.getByRole('link', { name: 'Groups' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Activity' })).not.toHaveAttribute('aria-current');
  });
});

describe('SyncStatusBadge', () => {
  it('reports online state from the browser', () => {
    render(<SyncStatusBadge />);
    expect(screen.getByRole('status')).toHaveTextContent('Online');
  });

  it('switches to offline when the browser loses connectivity', () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    render(<SyncStatusBadge />);
    expect(screen.getByRole('status')).toHaveTextContent('Online');

    onLine.mockReturnValue(false);
    // The listener sets state outside React's event system, so the
    // resulting render has to be flushed inside act().
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });

    expect(screen.getByRole('status')).toHaveTextContent('Offline');
    onLine.mockRestore();
  });
});
