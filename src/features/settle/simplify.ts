import { signedPaise, type Paise } from '@/lib/money';
import type { MemberBalance } from '@/features/settle/balances';

/**
 * Debt simplification — the greedy min-cash-flow algorithm.
 *
 * ## The problem
 *
 * After a trip, a group of six might owe each other in a tangle: Asha owes
 * Ravi, Ravi owes Priya, Priya owes Asha. Settling those literally means six
 * payments that largely cancel out. What everyone actually wants is the
 * shortest list of payments that leaves every balance at zero.
 *
 * ## The algorithm
 *
 * Only the *net* position of each person matters — who originally paid whom is
 * irrelevant to clearing the books. So: repeatedly take the largest debtor and
 * the largest creditor and settle the smaller of the two amounts between them.
 * Each step zeroes at least one person, so it terminates in at most `n - 1`
 * transfers, against up to `n(n-1)/2` for paying everyone back individually.
 *
 * ## What this is and is not
 *
 * This is the greedy heuristic, not an optimal solver. Finding the true
 * minimum number of transfers is NP-hard (it is equivalent to a partition
 * problem), but greedy is within one transfer of optimal in practice and runs
 * instantly on group sizes that exist in real life. For a six-person trip the
 * difference is nil; the readability of the result matters more.
 *
 * ## Determinism
 *
 * Ties are broken by member id, so every device simplifies an identical set of
 * balances into an identical list of payments. Without that, two phones would
 * suggest different-looking settlements for the same group and people would
 * reasonably assume one of them was wrong.
 */

export interface Transfer {
  readonly from_member_id: string;
  readonly to_member_id: string;
  readonly amount_paise: Paise;
}

interface Position {
  readonly memberId: string;
  amount: number;
}

/** Sort by amount descending, then member id ascending for a stable tie-break. */
function byAmountThenId(a: Position, b: Position): number {
  return b.amount - a.amount || a.memberId.localeCompare(b.memberId);
}

export function simplifyDebts(balances: readonly MemberBalance[]): Transfer[] {
  const creditors: Position[] = [];
  const debtors: Position[] = [];

  for (const balance of balances) {
    if (balance.net_paise > 0) {
      creditors.push({ memberId: balance.member_id, amount: balance.net_paise });
    } else if (balance.net_paise < 0) {
      debtors.push({ memberId: balance.member_id, amount: 0 - balance.net_paise });
    }
  }

  if (creditors.length === 0 || debtors.length === 0) {
    return [];
  }

  creditors.sort(byAmountThenId);
  debtors.sort(byAmountThenId);

  const transfers: Transfer[] = [];
  let creditorIndex = 0;
  let debtorIndex = 0;

  while (creditorIndex < creditors.length && debtorIndex < debtors.length) {
    const creditor = creditors[creditorIndex];
    const debtor = debtors[debtorIndex];
    if (creditor === undefined || debtor === undefined) {
      break;
    }

    // Settle as much as possible in one payment: the smaller of what the
    // debtor owes and what the creditor is due. One of them hits zero.
    const amount = Math.min(creditor.amount, debtor.amount);
    if (amount > 0) {
      transfers.push({
        from_member_id: debtor.memberId,
        to_member_id: creditor.memberId,
        amount_paise: signedPaise(amount),
      });
      creditor.amount -= amount;
      debtor.amount -= amount;
    }

    if (creditor.amount === 0) {
      creditorIndex += 1;
    }
    if (debtor.amount === 0) {
      debtorIndex += 1;
    }
  }

  return transfers;
}

/**
 * The transfers involving one person, which is all the settle-up screen shows
 * them: what they need to pay, and what they are waiting to receive.
 */
export function transfersForMember(
  transfers: readonly Transfer[],
  memberId: string,
): { readonly toPay: Transfer[]; readonly toReceive: Transfer[] } {
  return {
    toPay: transfers.filter((transfer) => transfer.from_member_id === memberId),
    toReceive: transfers.filter((transfer) => transfer.to_member_id === memberId),
  };
}
