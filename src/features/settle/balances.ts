import type { ExpenseRow, ExpenseSplitRow, SettlementRow } from '@/db/types';
import { ZERO_PAISE, signedPaise, type Paise } from '@/lib/money';

/**
 * Who owes what.
 *
 * A member's *net* balance is a single signed number: positive means the group
 * owes them, negative means they owe the group. It is built from three
 * movements:
 *
 * - paying for an expense credits you the full amount,
 * - being in an expense's split debits you your share,
 * - settling up moves money between two people directly.
 *
 * Because every expense's splits sum to exactly the expense amount (enforced
 * in the expense repository), the net balances of a group always sum to zero.
 * That is not a nicety — it is the invariant that makes the group settleable
 * at all, and {@link assertBalancesSettle} checks it.
 */

export interface MemberBalance {
  readonly member_id: string;
  /** Positive: owed to them. Negative: they owe. */
  readonly net_paise: Paise;
  /** Total they paid out for the group. */
  readonly paid_paise: Paise;
  /** Total of their shares across all expenses. */
  readonly share_paise: Paise;
}

export interface ComputeBalancesArgs {
  /** Every live member, so people with no activity still appear at ₹0. */
  readonly memberIds: readonly string[];
  readonly expenses: readonly ExpenseRow[];
  readonly splits: readonly ExpenseSplitRow[];
  readonly settlements: readonly SettlementRow[];
}

export function computeBalances({
  memberIds,
  expenses,
  splits,
  settlements,
}: ComputeBalancesArgs): MemberBalance[] {
  const paid = new Map<string, number>();
  const shared = new Map<string, number>();
  const settled = new Map<string, number>();

  const add = (map: Map<string, number>, key: string, amount: number): void => {
    map.set(key, (map.get(key) ?? 0) + amount);
  };

  for (const expense of expenses) {
    if (expense.deleted === 1) {
      continue;
    }
    add(paid, expense.paid_by_member_id, expense.amount_paise);
  }

  for (const split of splits) {
    if (split.deleted === 1) {
      continue;
    }
    add(shared, split.member_id, split.amount_paise);
  }

  for (const settlement of settlements) {
    if (settlement.deleted === 1) {
      continue;
    }
    // Paying someone reduces what you owe and reduces what they are owed.
    add(settled, settlement.from_member_id, settlement.amount_paise);
    add(settled, settlement.to_member_id, 0 - settlement.amount_paise);
  }

  return memberIds.map((memberId) => {
    const paidAmount = paid.get(memberId) ?? 0;
    const shareAmount = shared.get(memberId) ?? 0;
    const settledAmount = settled.get(memberId) ?? 0;
    return {
      member_id: memberId,
      net_paise: signedPaise(paidAmount - shareAmount + settledAmount),
      paid_paise: signedPaise(paidAmount),
      share_paise: signedPaise(shareAmount),
    };
  });
}

/**
 * Sanity check: balances must sum to zero.
 *
 * A non-zero sum means money appeared or vanished — a corrupted expense whose
 * splits do not add up, or a settlement referencing a member outside the
 * group. Worth catching loudly rather than showing someone a balance that
 * quietly does not reconcile.
 */
export function assertBalancesSettle(balances: readonly MemberBalance[]): void {
  const total = balances.reduce((sum, balance) => sum + balance.net_paise, 0);
  if (total !== 0) {
    throw new Error(
      `Balances do not sum to zero (off by ${String(total)} paise) — the group's expenses are inconsistent`,
    );
  }
}

export interface OverallBalance {
  /** Total owed to you across everything. */
  readonly owed_to_you: Paise;
  /** Total you owe across everything. */
  readonly you_owe: Paise;
  /** owed_to_you - you_owe. */
  readonly net: Paise;
}

/**
 * Roll up one person's position.
 *
 * Deliberately *not* just the net: "you are owed ₹2,000 and you owe ₹1,800" is
 * a materially different situation from "you are owed ₹200", and collapsing
 * them hides who still needs paying.
 */
export function summarizeForMember(
  balances: readonly MemberBalance[],
  memberIds: readonly string[],
): OverallBalance {
  const mine = new Set(memberIds);
  let owed = 0;
  let owes = 0;

  for (const balance of balances) {
    if (!mine.has(balance.member_id)) {
      continue;
    }
    if (balance.net_paise > 0) {
      owed += balance.net_paise;
    } else {
      owes -= balance.net_paise;
    }
  }

  return {
    owed_to_you: signedPaise(owed),
    you_owe: signedPaise(owes),
    net: signedPaise(owed - owes),
  };
}

/** The empty summary, for groups with nothing in them yet. */
export const ZERO_SUMMARY: OverallBalance = {
  owed_to_you: ZERO_PAISE,
  you_owe: ZERO_PAISE,
  net: ZERO_PAISE,
};
