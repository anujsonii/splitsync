import { Outlet } from 'react-router-dom';
import { BottomNav } from '@/app/BottomNav';
import { SyncStatusBadge } from '@/app/SyncStatusBadge';
import { SyncStuckBanner } from '@/app/SyncStuckBanner';
import { Toaster } from '@/components/ui/sonner';

/**
 * Mobile-first app frame: a compact sticky header, a scrolling outlet, and a
 * bottom navigation bar on small screens. `pb-20` leaves room for that bar;
 * `pb-safe` keeps content clear of the iOS home indicator.
 */
export function AppLayout() {
  return (
    <div className="bg-background flex min-h-dvh flex-col">
      <a
        href="#main"
        className="focus:bg-primary focus:text-primary-foreground sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-50 focus:rounded-md focus:px-3 focus:py-2 focus:text-sm"
      >
        Skip to content
      </a>

      <header className="border-border/70 bg-background/80 sticky top-0 z-30 border-b backdrop-blur-lg">
        <div className="mx-auto flex h-14 w-full max-w-2xl items-center justify-between px-4">
          <div className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="bg-primary text-primary-foreground grid size-7 place-items-center rounded-lg text-sm font-bold"
            >
              S
            </span>
            <span className="text-base font-semibold tracking-tight">SplitSync</span>
          </div>
          <SyncStatusBadge />
        </div>
      </header>

      <main id="main" className="mx-auto w-full max-w-2xl flex-1 px-4 pt-5 pb-24">
        <SyncStuckBanner />
        <Outlet />
      </main>

      <BottomNav />
      <Toaster />
    </div>
  );
}
