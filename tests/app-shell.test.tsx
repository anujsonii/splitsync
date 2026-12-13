import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { BottomNav } from '@/app/BottomNav';
import { SyncStatusBadge } from '@/app/SyncStatusBadge';
import { GroupsPage } from '@/features/groups/GroupsPage';
import { SyncContext } from '@/sync/sync-context';
import type { SyncStatus } from '@/sync/engine';

const BASE_STATUS: SyncStatus = {
  phase: 'synced',
  pending: 0,
  lastSyncedAt: null,
  error: null,
  stuck: false,
};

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
  /** Render the badge with a sync status supplied directly. */
  function renderBadge(status: Partial<SyncStatus>, isConfigured = true) {
    const value = {
      status: { ...BASE_STATUS, ...status },
      syncNow: () => undefined,
      isConfigured,
    };
    return render(
      <SyncContext.Provider value={value}>
        <SyncStatusBadge />
      </SyncContext.Provider>,
    );
  }

  it('says the app is local-only when sync was never set up', () => {
    renderBadge({ phase: 'disabled' }, false);
    // Not an error and not a nag: without Supabase this is a complete app
    // that keeps everything on one device.
    expect(screen.getByRole('button')).toHaveTextContent('On this device');
    expect(screen.getByRole('button')).toBeDisabled();
  });

  it('confirms when everything local has reached the server', () => {
    renderBadge({ phase: 'synced', pending: 0 });
    expect(screen.getByRole('button')).toHaveTextContent('Synced');
  });

  it('counts what is still waiting, so nothing looks silently lost', () => {
    renderBadge({ phase: 'offline', pending: 3 });
    expect(screen.getByRole('button')).toHaveTextContent('Offline · 3 changes');
  });

  it('uses the singular for one pending change', () => {
    renderBadge({ phase: 'offline', pending: 1 });
    expect(screen.getByRole('button')).toHaveTextContent('Offline · 1 change');
  });

  it('reads as offline, not broken, when there is nothing to send', () => {
    renderBadge({ phase: 'offline', pending: 0 });
    const badge = screen.getByRole('button');
    expect(badge).toHaveTextContent('Offline');
    expect(badge.className).not.toContain('destructive');
  });

  it('shows a retry in progress rather than an error message', () => {
    renderBadge({ phase: 'error', pending: 2, error: 'network down' });
    const badge = screen.getByRole('button');
    expect(badge).toHaveTextContent('Retrying · 2 changes');
    expect(badge).toHaveAttribute('title', 'network down');
  });

  it('escalates only when the queue has stopped making progress', () => {
    renderBadge({ phase: 'error', pending: 2, stuck: true });
    const badge = screen.getByRole('button');
    expect(badge).toHaveTextContent('2 changes stuck');
    // The one case that genuinely warrants alarm: changes that may never
    // leave this device unless someone intervenes.
    expect(badge.className).toContain('destructive');
  });

  it('cannot be pressed while a sync is already running', () => {
    renderBadge({ phase: 'syncing' });
    expect(screen.getByRole('button')).toBeDisabled();
  });

  it('retries when pressed', async () => {
    const user = userEvent.setup();
    let retried = 0;
    render(
      <SyncContext.Provider
        value={{
          status: { ...BASE_STATUS, phase: 'offline', pending: 2 },
          syncNow: () => {
            retried += 1;
          },
          isConfigured: true,
        }}
      >
        <SyncStatusBadge />
      </SyncContext.Provider>,
    );

    await user.click(screen.getByRole('button'));
    expect(retried).toBe(1);
  });
});
