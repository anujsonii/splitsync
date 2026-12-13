import { ZERO_PAISE, addPaise, paise, signedPaise, subtractPaise, type Paise } from '@/lib/money';
import type { MemberSplit } from '@/features/expenses/splits';

/**
 * Turning "who ate what" into what each person owes.
 *
 * Two rules, in order:
 *
 * 1. Each item's cost is divided equally among the people assigned to it.
 * 2. Everything that is not an item — tax, service charge, a discount, the
 *    rounding on the printed total — is divided **in proportion to** what each
 *    person's items came to.
 *
 * Proportional, not equal, because tax is charged on the food: someone who
 * ordered a ₹90 dosa did not incur the same GST as someone who ordered a
 * ₹900 thali, and splitting it equally would quietly transfer money from the
 * light eater to the heavy one — the exact unfairness itemising exists to fix.
 *
 * The output always sums to the bill, to the paise. That is the invariant the
 * whole module exists to guarantee, and it is enforced at the end rather than
 * hoped for.
 */

export interface AssignableItem {
  /** Stable within one scan; only used to join items to assignments. */
  readonly id: string;
  readonly name: string;
  readonly amount: Paise;
  /** Members sharing this item. Empty means nobody has claimed it yet. */
  readonly memberIds: readonly string[];
}

export interface Allocation {
  readonly splits: readonly MemberSplit[];
  /** Items nobody has claimed; the UI blocks saving while any remain. */
  readonly unassigned: readonly AssignableItem[];
  /** Tax, service charge and rounding, as distributed. */
  readonly extraPaise: Paise;
  readonly valid: boolean;
  readonly error: string | null;
}

/**
 * Split an integer amount into `count` parts whose sum is exactly the amount.
 *
 * The leftover paise go to the earliest parts. Identical rule to
 * `splitEqually` in the money module, repeated here rather than reused because
 * this operates per item and the shapes do not line up.
 */
function divideEvenly(amount: Paise, count: number): number[] {
  const base = Math.floor(amount / count);
  const remainder = amount - base * count;
  return Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
}

/**
 * Distribute `amount` across `weights` in proportion, exactly.
 *
 * Largest-remainder method: everyone gets their floor, then the paise left
 * over go to whoever was cut by the most, ties broken by position so the
 * result is reproducible.
 *
 * `BigInt` is not decoration. The weights here are rupee amounts in paise, not
 * the small share counts the money module's splitters take, so
 * `amount * weight` can exceed `Number.MAX_SAFE_INTEGER` and would silently
 * lose precision — turning an exact split into one that is off by a paisa for
 * no visible reason.
 */
function distributeProportionally(amount: number, weights: readonly number[]): number[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const count = weights.length;

  if (count === 0) {
    return [];
  }
  if (total === 0) {
    // Nobody has any items, so proportion is undefined. Fall back to an even
    // split, which is the only defensible answer.
    return divideEvenly(paise(Math.abs(amount)), count).map((part) => (amount < 0 ? -part : part));
  }

  const negative = amount < 0;
  const magnitude = BigInt(Math.abs(amount));
  const totalBig = BigInt(total);

  const shares: number[] = [];
  const remainders: { index: number; remainder: bigint }[] = [];
  let assigned = 0n;

  weights.forEach((weight, index) => {
    const product = magnitude * BigInt(weight);
    const share = product / totalBig;
    shares.push(Number(share));
    remainders.push({ index, remainder: product % totalBig });
    assigned += share;
  });

  let leftover = magnitude - assigned;
  remainders.sort((a, b) => {
    if (a.remainder === b.remainder) {
      return a.index - b.index;
    }
    return a.remainder > b.remainder ? -1 : 1;
  });

  for (const entry of remainders) {
    if (leftover <= 0n) {
      break;
    }
    const current = shares[entry.index];
    if (current !== undefined) {
      shares[entry.index] = current + 1;
    }
    leftover -= 1n;
  }

  return negative ? shares.map((share) => -share) : shares;
}

export interface AllocateInput {
  readonly items: readonly AssignableItem[];
  /**
   * The amount the expense will be created for — normally the printed total,
   * so the split covers what was actually charged rather than what the items
   * happen to add up to.
   */
  readonly total: Paise;
  /**
   * Everyone who should appear in the split, in a stable order. Members with
   * no items still appear, at zero, so the expense records that they were
   * present and owed nothing.
   */
  readonly memberIds: readonly string[];
}

/**
 * Allocate an itemised bill.
 *
 * Returns `valid: false` with a message rather than throwing: this runs on
 * every keystroke while the user is assigning items, and a half-finished
 * assignment is a normal state, not an error.
 */
export function allocateItems({ items, total, memberIds }: AllocateInput): Allocation {
  const unassigned = items.filter((item) => item.memberIds.length === 0);

  if (memberIds.length === 0) {
    return {
      splits: [],
      unassigned,
      extraPaise: ZERO_PAISE,
      valid: false,
      error: 'Add someone to the group before splitting a receipt',
    };
  }

  const index = new Map(memberIds.map((id, position) => [id, position]));
  const perMember = new Array<number>(memberIds.length).fill(0);

  for (const item of items) {
    // Assignments to someone who has since been removed from the group are
    // dropped rather than silently charged to the group, which would make the
    // split not add up.
    const recipients = item.memberIds.filter((id) => index.has(id));
    if (recipients.length === 0) {
      continue;
    }
    const parts = divideEvenly(item.amount, recipients.length);
    recipients.forEach((id, position) => {
      const at = index.get(id);
      const part = parts[position];
      if (at !== undefined && part !== undefined) {
        perMember[at] = (perMember[at] ?? 0) + part;
      }
    });
  }

  const itemisedTotal = perMember.reduce((sum, value) => sum + value, 0);

  // Everything the items do not account for: tax, service charge, a discount
  // (negative), and any rounding on the printed total.
  const extra = total - itemisedTotal;
  const extraShares = distributeProportionally(extra, perMember);
  extraShares.forEach((share, position) => {
    perMember[position] = (perMember[position] ?? 0) + share;
  });

  if (unassigned.length > 0) {
    const noun = unassigned.length === 1 ? 'item' : 'items';
    return {
      splits: [],
      unassigned,
      extraPaise: signedPaise(extra),
      valid: false,
      error: `Assign ${String(unassigned.length)} ${noun} to someone`,
    };
  }

  const splits: MemberSplit[] = memberIds.map((id, position) => ({
    member_id: id,
    amount_paise: signedPaise(perMember[position] ?? 0),
  }));

  const sum = splits.reduce<Paise>((acc, split) => addPaise(acc, split.amount_paise), ZERO_PAISE);
  if (sum !== total) {
    // Unreachable: the proportional step distributes the exact difference. It
    // is checked anyway because a split that does not add up to the expense
    // violates the invariant every balance in the app is computed from, and a
    // loud failure here is far better than a group whose numbers never settle.
    return {
      splits,
      unassigned: [],
      extraPaise: signedPaise(extra),
      valid: false,
      error: `Split adds up to ${String(sum)} paise, expected ${String(total)}`,
    };
  }

  return {
    splits,
    unassigned: [],
    extraPaise: signedPaise(extra),
    valid: true,
    error: null,
  };
}

/** What one member owes, for the per-person summary under the item list. */
export function memberShare(allocation: Allocation, memberId: string): Paise {
  const split = allocation.splits.find((entry) => entry.member_id === memberId);
  return split?.amount_paise ?? ZERO_PAISE;
}

/** Assign every item to everyone — the usual starting point for a shared meal. */
export function assignAllTo(
  items: readonly AssignableItem[],
  memberIds: readonly string[],
): AssignableItem[] {
  return items.map((item) => ({ ...item, memberIds: [...memberIds] }));
}

/** Toggle one member's claim on one item. */
export function toggleAssignment(
  items: readonly AssignableItem[],
  itemId: string,
  memberId: string,
): AssignableItem[] {
  return items.map((item) => {
    if (item.id !== itemId) {
      return item;
    }
    const has = item.memberIds.includes(memberId);
    return {
      ...item,
      memberIds: has
        ? item.memberIds.filter((id) => id !== memberId)
        : [...item.memberIds, memberId],
    };
  });
}

/** Total of everything, for the header. */
export function itemsTotal(items: readonly AssignableItem[]): Paise {
  return items.reduce<Paise>((sum, item) => addPaise(sum, item.amount), ZERO_PAISE);
}

/** How much of the bill is not itemised, for the "+ tax" line. */
export function extraOf(total: Paise, items: readonly AssignableItem[]): Paise {
  return signedPaise(subtractPaise(total, itemsTotal(items)));
}
