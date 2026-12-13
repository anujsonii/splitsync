import { useState } from 'react';
import { ArrowRight, HandCoins, PartyPopper } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/EmptyState';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import { absPaise, formatPaise } from '@/lib/money';
import type { Transfer } from '@/features/settle/simplify';
import type { GroupLedger } from '@/features/settle/useBalances';
import { SettleUpDialog } from '@/features/settle/SettleUpDialog';

/**
 * Balances and the suggested settle-up plan.
 *
 * Two sections, deliberately. "Who owes what" is the raw truth people want to
 * audit; the settle-up plan is the simplified version they should act on.
 * Showing only the plan would make the numbers feel like magic, and showing
 * only the balances leaves everyone to work out the payments by hand.
 */
export function BalancesPanel({
  groupId,
  groupName,
  ledger,
  names,
}: {
  readonly groupId: string;
  readonly groupName: string;
  readonly ledger: GroupLedger;
  readonly names: ReadonlyMap<string, string>;
}) {
  const [settling, setSettling] = useState<Transfer | null>(null);
  const { balances, transfers, upiByMember } = ledger;

  const active = balances.filter((balance) => balance.net_paise !== 0);
  const nameOf = (memberId: string) => names.get(memberId) ?? 'Member';

  if (balances.length === 0) {
    return (
      <EmptyState
        icon={HandCoins}
        title="Nothing to settle"
        description="Add an expense and the balances will appear here."
      />
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-3">
        <h2 className="text-muted-foreground text-sm font-medium">Who owes what</h2>
        {active.length === 0 ? (
          <div className="border-border bg-card flex items-center gap-3 rounded-xl border p-4">
            <PartyPopper aria-hidden="true" className="size-5 text-[var(--positive)]" />
            <p className="text-sm">Everyone is square.</p>
          </div>
        ) : (
          <ul className="divide-border border-border flex flex-col divide-y rounded-xl border">
            {active.map((balance) => {
              const owed = balance.net_paise > 0;
              return (
                <li key={balance.member_id} className="flex items-center gap-3 p-3">
                  <span className="min-w-0 flex-1 truncate text-sm">
                    {nameOf(balance.member_id)}
                  </span>
                  <span className="text-muted-foreground text-xs">{owed ? 'is owed' : 'owes'}</span>
                  <span
                    className={cn(
                      'amount shrink-0 text-sm font-medium',
                      owed ? 'text-[var(--positive)]' : 'text-[var(--negative)]',
                    )}
                  >
                    {formatPaise(absPaise(balance.net_paise))}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {transfers.length > 0 && (
        <>
          <Separator />
          <section className="flex flex-col gap-3">
            <div>
              <h2 className="text-muted-foreground text-sm font-medium">Simplest way to settle</h2>
              <p className="text-muted-foreground text-xs">
                {transfers.length === 1
                  ? 'One payment clears the group.'
                  : `${String(transfers.length)} payments clear the group.`}
              </p>
            </div>

            <ul className="flex flex-col gap-2">
              {transfers.map((transfer) => (
                <li
                  key={`${transfer.from_member_id}-${transfer.to_member_id}`}
                  className="border-border bg-card flex items-center gap-3 rounded-xl border p-3"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                    <span className="truncate">{nameOf(transfer.from_member_id)}</span>
                    <ArrowRight
                      aria-hidden="true"
                      className="text-muted-foreground size-3.5 shrink-0"
                    />
                    <span className="truncate">{nameOf(transfer.to_member_id)}</span>
                  </span>
                  <span className="amount shrink-0 text-sm font-medium">
                    {formatPaise(transfer.amount_paise)}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setSettling(transfer);
                    }}
                  >
                    Settle
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}

      {settling !== null && (
        <SettleUpDialog
          groupId={groupId}
          groupName={groupName}
          fromMemberId={settling.from_member_id}
          toMemberId={settling.to_member_id}
          fromName={nameOf(settling.from_member_id)}
          toName={nameOf(settling.to_member_id)}
          payeeUpiId={upiByMember.get(settling.to_member_id) ?? null}
          suggestedAmount={settling.amount_paise}
          open={settling !== null}
          onOpenChange={(open) => {
            if (!open) {
              setSettling(null);
            }
          }}
        />
      )}
    </div>
  );
}
