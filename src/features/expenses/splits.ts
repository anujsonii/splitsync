import type { SplitType } from '@/db/types';
import {
  MAX_WEIGHT,
  ZERO_PAISE,
  parseAmountToPaise,
  signedPaise,
  splitByPercent,
  splitByShares,
  splitEqually,
  subtractPaise,
  sumPaise,
  type Paise,
} from '@/lib/money';

/**
 * Turning a form into a set of per-member shares.
 *
 * This is the one place that knows how each split type behaves, and it is a
 * pure function so the same code validates the form live *and* produces the
 * rows the repository writes. The alternative — validating in the component
 * and recomputing in the repository — is how the two drift apart and the
 * "splits must sum to the total" invariant quietly breaks.
 *
 * It never throws for bad user input. It returns a best-effort result plus
 * `error` and `remaining`, because a half-filled form is the normal state of a
 * form being filled in, and the UI needs to show "₹120.00 left to assign"
 * rather than a stack trace.
 */

export interface SplitParticipant {
  readonly memberId: string;
  /** Unchecked members are excluded from the expense entirely. */
  readonly included: boolean;
  /**
   * Raw text from the member's input: rupees for `exact`/`itemized`, a
   * percentage for `percent`, a share count for `shares`. Unused for `equal`.
   */
  readonly value: string;
}

export interface MemberSplit {
  readonly member_id: string;
  readonly amount_paise: Paise;
}

export interface SplitComputation {
  /** One entry per included member. Best-effort while the form is invalid. */
  readonly splits: readonly MemberSplit[];
  readonly valid: boolean;
  /** A single message to show under the split editor, or null. */
  readonly error: string | null;
  /** `total - assigned`: positive means still to assign, negative means over. */
  readonly remaining: Paise;
}

function failure(
  splits: readonly MemberSplit[],
  error: string,
  remaining: Paise = ZERO_PAISE,
): SplitComputation {
  return { splits, valid: false, error, remaining };
}

function zeroSplits(participants: readonly SplitParticipant[]): MemberSplit[] {
  return participants.map((participant) => ({
    member_id: participant.memberId,
    amount_paise: ZERO_PAISE,
  }));
}

/** Parse a percentage with at most two decimal places. */
function parsePercent(value: string): number | null {
  const cleaned = value.trim().replace(/%$/, '').trim();
  if (cleaned === '') {
    return 0;
  }
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) {
    return null;
  }
  return Number.parseFloat(cleaned);
}

/** Parse a non-negative whole number of shares. */
function parseShares(value: string): number | null {
  const cleaned = value.trim();
  if (cleaned === '') {
    return 0;
  }
  if (!/^\d+$/.test(cleaned)) {
    return null;
  }
  const shares = Number.parseInt(cleaned, 10);
  return shares > MAX_WEIGHT ? null : shares;
}

export interface ComputeSplitsArgs {
  readonly total: Paise;
  readonly splitType: SplitType;
  readonly participants: readonly SplitParticipant[];
}

export function computeSplits({
  total,
  splitType,
  participants,
}: ComputeSplitsArgs): SplitComputation {
  const included = participants.filter((participant) => participant.included);

  if (included.length === 0) {
    return failure(zeroSplits(participants), 'Select at least one person to split with', total);
  }
  if (total <= 0) {
    return failure(zeroSplits(included), 'Enter an amount first', ZERO_PAISE);
  }

  switch (splitType) {
    case 'equal': {
      const amounts = splitEqually(total, included.length);
      return {
        splits: included.map((participant, index) => ({
          member_id: participant.memberId,
          amount_paise: amounts[index] ?? ZERO_PAISE,
        })),
        valid: true,
        error: null,
        remaining: ZERO_PAISE,
      };
    }

    // An itemized expense arrives with each member's total already worked out
    // from the receipt (Phase 6), so it validates exactly like `exact`.
    case 'exact':
    case 'itemized': {
      const amounts: Paise[] = [];
      for (const participant of included) {
        const trimmed = participant.value.trim();
        if (trimmed === '') {
          amounts.push(ZERO_PAISE);
          continue;
        }
        const parsed = parseAmountToPaise(trimmed);
        if (!parsed.ok) {
          return failure(zeroSplits(included), parsed.error, total);
        }
        amounts.push(parsed.value);
      }

      const splits = included.map((participant, index) => ({
        member_id: participant.memberId,
        amount_paise: amounts[index] ?? ZERO_PAISE,
      }));
      const remaining = subtractPaise(total, sumPaise(amounts));
      if (remaining !== 0) {
        return failure(splits, 'The shares must add up to the total', remaining);
      }
      return { splits, valid: true, error: null, remaining: ZERO_PAISE };
    }

    case 'percent': {
      const percents: number[] = [];
      for (const participant of included) {
        const parsed = parsePercent(participant.value);
        if (parsed === null) {
          return failure(zeroSplits(included), 'Percentages allow at most 2 decimal places', total);
        }
        percents.push(parsed);
      }

      // Compare in basis points: 33.33 + 33.33 + 33.34 is not exactly 100 in
      // floating point, but 3333 + 3333 + 3334 is exactly 10000.
      const basisPoints = percents.reduce((acc, percent) => acc + Math.round(percent * 100), 0);
      if (basisPoints !== 10_000) {
        const off = (basisPoints - 10_000) / 100;
        return failure(
          zeroSplits(included),
          off > 0 ? `That is ${off.toFixed(2)}% over 100%` : `${(-off).toFixed(2)}% left to assign`,
          // Show the rupee value of the unassigned percentage.
          signedPaise(Math.round((total * (10_000 - basisPoints)) / 10_000)),
        );
      }

      const amounts = splitByPercent(total, percents);
      return {
        splits: included.map((participant, index) => ({
          member_id: participant.memberId,
          amount_paise: amounts[index] ?? ZERO_PAISE,
        })),
        valid: true,
        error: null,
        remaining: ZERO_PAISE,
      };
    }

    case 'shares': {
      const weights: number[] = [];
      for (const participant of included) {
        const parsed = parseShares(participant.value);
        if (parsed === null) {
          return failure(
            zeroSplits(included),
            `Shares must be whole numbers up to ${String(MAX_WEIGHT)}`,
            total,
          );
        }
        weights.push(parsed);
      }
      if (weights.every((weight) => weight === 0)) {
        return failure(zeroSplits(included), 'Give at least one person a share', total);
      }

      const amounts = splitByShares(total, weights);
      return {
        splits: included.map((participant, index) => ({
          member_id: participant.memberId,
          amount_paise: amounts[index] ?? ZERO_PAISE,
        })),
        valid: true,
        error: null,
        remaining: ZERO_PAISE,
      };
    }
  }
}

/**
 * Seed the per-member inputs when the user switches split type, so the form
 * starts from something sensible instead of blank.
 */
export function suggestSplitValues(
  splitType: SplitType,
  total: Paise,
  participants: readonly SplitParticipant[],
): readonly SplitParticipant[] {
  const included = participants.filter((participant) => participant.included);
  if (included.length === 0) {
    return participants;
  }

  switch (splitType) {
    case 'equal': {
      return participants.map((participant) => ({ ...participant, value: '' }));
    }
    case 'exact':
    case 'itemized': {
      const amounts = splitEqually(total, included.length);
      let index = 0;
      return participants.map((participant) => {
        if (!participant.included) {
          return { ...participant, value: '' };
        }
        const amount = amounts[index] ?? ZERO_PAISE;
        index += 1;
        return { ...participant, value: (amount / 100).toFixed(2) };
      });
    }
    case 'percent': {
      // Basis points again, so the suggested percentages total exactly 100.
      const shares = splitEqually(10_000 as Paise, included.length);
      let index = 0;
      return participants.map((participant) => {
        if (!participant.included) {
          return { ...participant, value: '' };
        }
        const bp = shares[index] ?? 0;
        index += 1;
        return { ...participant, value: (bp / 100).toFixed(2) };
      });
    }
    case 'shares': {
      return participants.map((participant) => ({
        ...participant,
        value: participant.included ? '1' : '',
      }));
    }
  }
}
