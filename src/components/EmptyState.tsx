import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

interface EmptyStateProps {
  /** A lucide icon component, e.g. `UsersRound`. */
  readonly icon: LucideIcon;
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}

/**
 * Shared empty state. Every list in the app gets one of these instead of a
 * blank screen — an empty group list should still explain what to do next.
 */
export function EmptyState({ icon: Icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="border-border flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-14 text-center">
      <span className="bg-secondary grid size-11 place-items-center rounded-full">
        <Icon aria-hidden className="text-muted-foreground size-5" />
      </span>
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="text-muted-foreground max-w-xs text-sm">{description}</p>
      {action}
    </div>
  );
}
