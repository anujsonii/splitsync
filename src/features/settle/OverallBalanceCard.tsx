import { useLiveQuery } from 'dexie-react-hooks';
import { cn } from '@/lib/utils';
import { db } from '@/db/db';
import {
  listExpenses,
  listGroups,
  listMembers,
  listSettlements,
  listSplitsForGroup,
} from '@/db/queries';
import { formatPaise, type Paise } from '@/lib/money';
import { computeBalances, summarizeForMember, ZERO_SUMMARY } from '@/features/settle/balances';

/**
 * Your position across every group.
 *
 * "Owed to you" and "you owe" are shown side by side rather than collapsed
 * into one net figure: being owed ₹2,000 while owing ₹1,800 is a very
 * different situation from being owed ₹200, and only the first one means two
 * people still need to pay each other.
 */
export function OverallBalanceCard({ currentUserId }: { readonly currentUserId: string | null }) {
  const summary = useLiveQuery(async () => {
    if (currentUserId === null) {
      return ZERO_SUMMARY;
    }
    const groups = await listGroups(db);
    const myMemberIds: string[] = [];
    const allBalances = [];

    for (const group of groups) {
      const [members, expenses, splits, settlements] = await Promise.all([
        listMembers(group.id, db),
        listExpenses(group.id, db),
        listSplitsForGroup(group.id, db),
        listSettlements(group.id, db),
      ]);
      const mine = members.find((member) => member.user_id === currentUserId);
      if (mine !== undefined) {
        myMemberIds.push(mine.id);
      }
      allBalances.push(
        ...computeBalances({
          memberIds: members.map((member) => member.id),
          expenses,
          splits,
          settlements,
        }),
      );
    }

    return summarizeForMember(allBalances, myMemberIds);
  }, [currentUserId]);

  if (summary === undefined || (summary.owed_to_you === 0 && summary.you_owe === 0)) {
    return null;
  }

  return (
    <div className="grid grid-cols-2 gap-3">
      <Figure label="You are owed" amount={summary.owed_to_you} tone="positive" />
      <Figure label="You owe" amount={summary.you_owe} tone="negative" />
    </div>
  );
}

function Figure({
  label,
  amount,
  tone,
}: {
  readonly label: string;
  readonly amount: Paise;
  readonly tone: 'positive' | 'negative';
}) {
  return (
    <div className="border-border bg-card rounded-xl border p-3">
      <p className="text-muted-foreground text-xs">{label}</p>
      <p
        className={cn(
          'amount text-lg font-semibold',
          amount === 0
            ? 'text-muted-foreground'
            : tone === 'positive'
              ? 'text-[var(--positive)]'
              : 'text-[var(--negative)]',
        )}
      >
        {formatPaise(amount, { compact: true })}
      </p>
    </div>
  );
}
