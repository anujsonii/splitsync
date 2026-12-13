import { NavLink } from 'react-router-dom';
import { History, UsersRound, UserRound } from 'lucide-react';
import { cn } from '@/lib/utils';
import { routes } from '@/app/routes';

const items = [
  { to: routes.groups, label: 'Groups', icon: UsersRound, end: true },
  { to: routes.activity, label: 'Activity', icon: History, end: false },
  { to: routes.account, label: 'Account', icon: UserRound, end: false },
] as const;

/**
 * Bottom navigation, the expected pattern for a phone-first finance app.
 * `NavLink` handles the active state and `aria-current` for us.
 */
export function BottomNav() {
  return (
    <nav
      aria-label="Main"
      className="border-border/70 bg-background/90 fixed inset-x-0 bottom-0 z-30 border-t pb-[env(safe-area-inset-bottom)] backdrop-blur-lg"
    >
      <ul className="mx-auto flex w-full max-w-2xl items-stretch">
        {items.map(({ to, label, icon: Icon, end }) => (
          <li key={to} className="flex-1">
            <NavLink
              to={to}
              end={end}
              className={({ isActive }) =>
                cn(
                  'flex h-16 flex-col items-center justify-center gap-1 text-xs font-medium transition-colors',
                  isActive ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
                )
              }
            >
              {({ isActive }) => (
                <>
                  <Icon aria-hidden="true" className={cn('size-5', isActive && 'stroke-[2.4]')} />
                  {label}
                </>
              )}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
