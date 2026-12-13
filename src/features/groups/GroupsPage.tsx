import { Link, useNavigate } from 'react-router-dom';
import { UsersRound } from 'lucide-react';
import { EmptyState } from '@/components/EmptyState';
import { InstallPrompt } from '@/app/InstallPrompt';
import { Skeleton } from '@/components/ui/skeleton';
import { routes } from '@/app/routes';
import { formatPaise } from '@/lib/money';
import { CreateGroupDialog } from '@/features/groups/CreateGroupDialog';
import { useGroupSummaries } from '@/features/groups/useGroups';
import { OverallBalanceCard } from '@/features/settle/OverallBalanceCard';
import { useWriteContext } from '@/hooks/useWriteContext';

/** Home screen: every group you are part of, newest activity first. */
export function GroupsPage() {
  const summaries = useGroupSummaries();
  const ctx = useWriteContext();
  const navigate = useNavigate();

  return (
    <section className="flex flex-col gap-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Groups</h1>
          <p className="text-muted-foreground text-sm">
            Split trips, flats and dinners — online or not.
          </p>
        </div>
        <CreateGroupDialog
          onCreated={(groupId) => {
            void navigate(routes.group(groupId));
          }}
        />
      </div>

      <OverallBalanceCard currentUserId={ctx?.userId ?? null} />

      <InstallPrompt />

      {/* undefined means the query has not resolved; [] means genuinely empty. */}
      {summaries === undefined ? (
        <ul className="flex flex-col gap-3" aria-busy="true" aria-label="Loading groups">
          {[0, 1, 2].map((key) => (
            <li key={key}>
              <Skeleton className="h-[74px] w-full rounded-xl" />
            </li>
          ))}
        </ul>
      ) : summaries.length === 0 ? (
        <EmptyState
          icon={UsersRound}
          title="No groups yet"
          description="Create one for your next trip, your flat, or tonight's dinner."
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {summaries.map(({ group, memberCount, total }) => (
            <li key={group.id}>
              <Link
                to={routes.group(group.id)}
                className="border-border bg-card hover:bg-accent/50 flex items-center gap-3 rounded-xl border p-4 transition-colors"
              >
                <span
                  aria-hidden="true"
                  className="bg-secondary grid size-11 place-items-center rounded-lg text-xl"
                >
                  {group.emoji}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{group.name}</span>
                  <span className="text-muted-foreground block text-sm">
                    {memberCount === 1 ? '1 member' : `${String(memberCount)} members`}
                  </span>
                </span>
                <span className="amount shrink-0 text-right">
                  <span className="block text-sm font-medium">
                    {formatPaise(total, { compact: true })}
                  </span>
                  <span className="text-muted-foreground block text-xs">total</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
