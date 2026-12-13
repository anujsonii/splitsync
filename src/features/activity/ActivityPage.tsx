import { useLiveQuery } from 'dexie-react-hooks';
import { Link } from 'react-router-dom';
import {
  ArrowRightLeft,
  CirclePlus,
  History,
  Pencil,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { db } from '@/db/db';
import { routes } from '@/app/routes';
import { EmptyState } from '@/components/EmptyState';
import { Skeleton } from '@/components/ui/skeleton';
import { formatPaise } from '@/lib/money';
import { useWriteContext } from '@/hooks/useWriteContext';
import {
  buildActivity,
  describeActivity,
  formatDay,
  groupByDay,
  type ActivityEvent,
  type ActivityKind,
} from '@/features/activity/activity';

/**
 * What the group has been up to, newest first.
 *
 * Reads the local database like every other screen, so it is complete and
 * instant offline and fills in as sync delivers other people's changes.
 */

const ICON: Record<ActivityKind, typeof History> = {
  'group-created': Users,
  'group-updated': Pencil,
  'group-deleted': Trash2,
  'member-joined': UserPlus,
  'member-left': UserMinus,
  'expense-added': CirclePlus,
  'expense-updated': Pencil,
  'expense-deleted': Trash2,
  'settlement-recorded': ArrowRightLeft,
  'settlement-deleted': Trash2,
};

/** Destructive events read differently from ordinary ones. */
function isRemoval(kind: ActivityKind): boolean {
  return kind.endsWith('deleted') || kind === 'member-left';
}

export function ActivityPage() {
  const ctx = useWriteContext();

  const events = useLiveQuery(async () => {
    const [groups, members, expenses, settlements, users] = await Promise.all([
      db.groups.toArray(),
      db.group_members.toArray(),
      db.expenses.toArray(),
      db.settlements.toArray(),
      db.users.toArray(),
    ]);

    // Member display names, resolved the same way the rest of the app does:
    // a guest's own name, else the linked user's, else their email.
    const userNames = new Map(users.map((user) => [user.id, user.name]));
    const names = new Map(
      members.map((member) => [
        member.id,
        member.guest_name !== null && member.guest_name !== ''
          ? member.guest_name
          : ((member.user_id === null ? null : userNames.get(member.user_id)) ??
            member.email ??
            'Member'),
      ]),
    );

    return { events: buildActivity({ groups, members, expenses, settlements, names }), userNames };
  }, []);

  if (events === undefined) {
    return (
      <section className="flex flex-col gap-5" aria-busy="true">
        <h1 className="text-2xl font-semibold tracking-tight">Activity</h1>
        <div aria-label="Loading activity" className="flex flex-col gap-3">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-14 w-full rounded-lg" />
          ))}
        </div>
      </section>
    );
  }

  if (events.events.length === 0) {
    return (
      <section className="flex flex-col gap-5">
        <h1 className="text-2xl font-semibold tracking-tight">Activity</h1>
        <EmptyState
          icon={History}
          title="Nothing has happened yet"
          description="Every expense added, edited or settled shows up here — including changes made on other devices."
        />
      </section>
    );
  }

  const days = groupByDay(events.events);
  const me = ctx?.userId;

  return (
    <section className="flex flex-col gap-5">
      <h1 className="text-2xl font-semibold tracking-tight">Activity</h1>

      <div className="flex flex-col gap-5">
        {days.map(([day, dayEvents]) => (
          <div key={day} className="flex flex-col gap-2">
            <h2 className="text-muted-foreground px-1 text-xs font-medium tracking-wide uppercase">
              {formatDay(day)}
            </h2>
            <ul className="flex flex-col gap-1">
              {dayEvents.map((event) => (
                <ActivityRow
                  key={event.id}
                  event={event}
                  actor={
                    event.actorUserId === me
                      ? 'You'
                      : (events.userNames.get(event.actorUserId) ?? 'Someone')
                  }
                />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

function ActivityRow({ event, actor }: { readonly event: ActivityEvent; readonly actor: string }) {
  const Icon = ICON[event.kind];
  const removal = isRemoval(event.kind);

  return (
    <li>
      <Link
        to={routes.group(event.groupId)}
        className="hover:bg-muted focus-visible:ring-ring flex items-center gap-3 rounded-lg px-2 py-2.5 transition-colors focus-visible:ring-2 focus-visible:outline-none"
      >
        <span
          aria-hidden="true"
          className={
            removal
              ? 'bg-destructive/10 text-destructive grid size-8 shrink-0 place-items-center rounded-full'
              : 'bg-secondary text-muted-foreground grid size-8 shrink-0 place-items-center rounded-full'
          }
        >
          <Icon className="size-4" />
        </span>

        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm">
            <span className="font-medium">{actor}</span> {describeActivity(event)}
          </span>
          <span className="text-muted-foreground block truncate text-xs">{event.groupName}</span>
        </span>

        {event.amount === null ? null : (
          <span
            className={
              removal
                ? 'amount text-muted-foreground shrink-0 text-sm line-through'
                : 'amount shrink-0 text-sm'
            }
          >
            {formatPaise(event.amount)}
          </span>
        )}
      </Link>
    </li>
  );
}
