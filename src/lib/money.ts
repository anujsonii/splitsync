/**
 * Money, as integer paise.
 *
 * ## Why this module exists
 *
 * Money in this app is *never* a float. `0.1 + 0.2 !== 0.3` in IEEE-754, and in
 * an expense splitter those lost fractions become a group that can never settle
 * to zero. So every amount is an integer number of paise (1 rupee = 100 paise):
 * ₹12.50 is `1250`.
 *
 * `Paise` is a *branded* number type, so a plain `number` cannot be passed where
 * `Paise` is expected. The only way into the system is through the constructors
 * here (`paise`, `rupeesToPaise`, `parseAmountToPaise`), all of which validate.
 * That turns "never use floats for money" from a review comment into a compile
 * error.
 *
 * The cost of branding is that `a + b` on two `Paise` widens back to `number`,
 * so arithmetic lives here too (`addPaise`, `sumPaise`, …). That is deliberate:
 * it keeps every rounding decision in one small, audited file.
 */

declare const PAISE_BRAND: unique symbol;

/** An integer amount in paise. Construct via {@link paise} and friends. */
export type Paise = number & { readonly [PAISE_BRAND]: 'paise' };

/** Zero rupees. */
export const ZERO_PAISE = 0 as Paise;

/**
 * Largest weight accepted by the proportional splitters (and the number of
 * basis points in 100%).
 */
export const MAX_WEIGHT = 10_000;

/**
 * Hard ceiling on a single amount: ₹100 crore, in paise.
 *
 * Two jobs. It rejects fat-finger input. More importantly it bounds the
 * `total * weight` product in {@link splitByShares}: with `total <= 1e11` and
 * `weight <= MAX_WEIGHT` (1e4) the product stays at 1e15, comfortably inside
 * `Number.MAX_SAFE_INTEGER` (~9.007e15), so the integer division is exact
 * rather than silently lossy.
 */
export const MAX_AMOUNT_PAISE = 100_000_000_000 as Paise;

export class MoneyError extends Error {
  override readonly name = 'MoneyError';
}

/** True when `value` is a safe, non-negative integer amount within range. */
export function isPaise(value: unknown): value is Paise {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_AMOUNT_PAISE
  );
}

/**
 * Brand a number as `Paise`, validating it first. Use for expense amounts,
 * which can never be negative.
 *
 * @throws {MoneyError} if the value is not a non-negative integer within range.
 */
export function paise(value: number): Paise {
  if (!Number.isFinite(value)) {
    throw new MoneyError(`Amount must be a finite number, got ${String(value)}`);
  }
  if (!Number.isInteger(value)) {
    throw new MoneyError(
      `Amount must be a whole number of paise, got ${String(value)}. ` +
        'Use parseAmountToPaise() or rupeesToPaise() to convert rupees.',
    );
  }
  if (value < 0) {
    throw new MoneyError(`Amount must not be negative, got ${String(value)}`);
  }
  if (value > MAX_AMOUNT_PAISE) {
    throw new MoneyError(`Amount ${String(value)} exceeds the maximum of ${MAX_AMOUNT_PAISE}`);
  }
  return value as Paise;
}

/**
 * Brand a possibly-negative amount — used for balances, where "you owe" is just
 * the negative side of the same quantity. Still integer-only.
 */
export function signedPaise(value: number): Paise {
  if (!Number.isFinite(value)) {
    throw new MoneyError(`Balance must be a finite number, got ${String(value)}`);
  }
  if (!Number.isInteger(value)) {
    throw new MoneyError(`Balance must be a whole number of paise, got ${String(value)}`);
  }
  if (Math.abs(value) > MAX_AMOUNT_PAISE) {
    throw new MoneyError(`Balance ${String(value)} exceeds the maximum magnitude`);
  }
  return value as Paise;
}

/* ------------------------------------------------------------------ *
 * Conversion
 * ------------------------------------------------------------------ */

/**
 * Convert a rupee amount to paise.
 *
 * Prefer {@link parseAmountToPaise} for anything a user typed: once `8.345` is
 * a JS `number` the precision is already gone and all this can do is round.
 * Use this for numbers the app computed itself.
 */
export function rupeesToPaise(rupees: number): Paise {
  if (!Number.isFinite(rupees)) {
    throw new MoneyError(`Rupee amount must be finite, got ${String(rupees)}`);
  }
  // Round half away from zero (what a cashier does) rather than JS's
  // round-half-up, which is asymmetric across zero.
  const scaled = rupees * 100;
  const rounded = Math.sign(scaled) * Math.round(Math.abs(scaled));
  return signedPaise(rounded === 0 ? 0 : rounded);
}

/**
 * Convert paise back to a rupee `number`.
 *
 * For display, CSV and UPI output only — never do arithmetic on the result.
 */
export function paiseToRupees(amount: Paise): number {
  return amount / 100;
}

/** `1,23,456` — Indian grouping: a final group of 3, preceded by groups of 2. */
const INDIAN_GROUPING = /^\d{1,2}(?:,\d{2})*,\d{3}$|^\d{1,3}$/;
/** `1,234,567` — Western grouping, accepted because people paste it. */
const WESTERN_GROUPING = /^\d{1,3}(?:,\d{3})+$/;

export type ParseAmountResult =
  { readonly ok: true; readonly value: Paise } | { readonly ok: false; readonly error: string };

/**
 * Parse a grouped digit string into an integer, rejecting malformed grouping
 * such as `1,2,3` or `12,34`.
 */
function parseGroupedDigits(text: string): number | null {
  if (text === '') {
    return 0;
  }
  if (!/^[\d,]+$/.test(text)) {
    return null;
  }
  if (text.includes(',') && !INDIAN_GROUPING.test(text) && !WESTERN_GROUPING.test(text)) {
    return null;
  }
  return Number.parseInt(text.replace(/,/g, ''), 10);
}

/**
 * Parse human-typed rupee input into paise, without ever creating a float.
 *
 * Accepts a `₹`/`Rs`/`INR` prefix, whitespace, Indian or Western digit grouping,
 * and up to two decimal places. The whole and fractional parts are parsed
 * separately as integers, so `"8.37"` becomes exactly `837` — not
 * `Math.round(8.37 * 100)`.
 *
 * Returns a result object instead of throwing: this is form input, where
 * invalid values are an expected state the UI renders as a message.
 */
export function parseAmountToPaise(input: string): ParseAmountResult {
  const generic = 'Enter a valid amount like 1250 or 1,250.50';
  const cleaned = input
    .trim()
    .replace(/^(?:₹|rs\.?|inr)\s*/i, '')
    .replace(/\s+/g, '');

  if (cleaned === '') {
    return { ok: false, error: 'Enter an amount' };
  }
  if (cleaned.startsWith('-')) {
    return { ok: false, error: 'Amount cannot be negative' };
  }

  const parts = cleaned.split('.');
  if (parts.length > 2) {
    return { ok: false, error: generic };
  }
  const [wholeText = '', fractionText] = parts;

  if (fractionText !== undefined) {
    if (!/^\d+$/.test(fractionText)) {
      return { ok: false, error: generic };
    }
    if (fractionText.length > 2) {
      return { ok: false, error: 'Amounts go down to paise — at most 2 decimal places' };
    }
  }
  if (wholeText === '' && (fractionText === undefined || fractionText === '')) {
    return { ok: false, error: generic };
  }

  const whole = parseGroupedDigits(wholeText);
  if (whole === null) {
    return { ok: false, error: generic };
  }
  // "12.5" means 50 paise, not 5 — pad to two digits before parsing.
  const fraction =
    fractionText === undefined || fractionText === ''
      ? 0
      : Number.parseInt(fractionText.padEnd(2, '0'), 10);

  const total = whole * 100 + fraction;
  if (total > MAX_AMOUNT_PAISE) {
    return { ok: false, error: 'That amount is too large' };
  }
  return { ok: true, value: total as Paise };
}

/* ------------------------------------------------------------------ *
 * Arithmetic
 * ------------------------------------------------------------------ */

export function addPaise(a: Paise, b: Paise): Paise {
  return signedPaise(a + b);
}

export function subtractPaise(a: Paise, b: Paise): Paise {
  return signedPaise(a - b);
}

export function negatePaise(a: Paise): Paise {
  // Expressed as subtraction because unary minus on a branded number type
  // discards the brand.
  return subtractPaise(ZERO_PAISE, a);
}

export function absPaise(a: Paise): Paise {
  return signedPaise(Math.abs(a));
}

export function sumPaise(amounts: readonly Paise[]): Paise {
  let total = 0;
  for (const amount of amounts) {
    total += amount;
  }
  return signedPaise(total);
}

/** Ascending comparator, for `Array.prototype.sort`. */
export function comparePaise(a: Paise, b: Paise): number {
  return a - b;
}

/* ------------------------------------------------------------------ *
 * Splitting
 * ------------------------------------------------------------------ */

/**
 * Every splitter floors its shares, which leaves `0 .. n-1` paise unassigned.
 * Someone has to absorb them, and the rule must be *deterministic*: two devices
 * splitting the same expense while offline have to produce byte-identical
 * splits, or the sync engine would see a phantom conflict. The rule is "one
 * extra paisa each to the earliest members, in the order the caller gave" —
 * stable, and explainable in the UI ("Asha covers the extra ₹0.01").
 */
function distributeRemainder(
  shares: number[],
  remainder: number,
  eligible: readonly number[],
): void {
  if (remainder === 0) {
    return;
  }
  if (eligible.length === 0) {
    throw new MoneyError('Cannot distribute the remainder: no eligible members');
  }
  for (let i = 0; i < remainder; i += 1) {
    const target = eligible[i % eligible.length] ?? 0;
    shares[target] = (shares[target] ?? 0) + 1;
  }
}

function assertSplitTotal(total: Paise, shares: readonly Paise[]): void {
  const sum = sumPaise(shares);
  if (sum !== total) {
    // Defensive: reaching this means a bug in this file, not bad input.
    throw new MoneyError(`Split invariant violated: shares sum to ${sum}, expected ${total}`);
  }
}

/**
 * Split `total` into `parts` equal shares.
 *
 * `splitEqually(1000, 3)` → `[334, 333, 333]`. The shares always sum to exactly
 * the total; leftover paise go to the earliest members.
 */
export function splitEqually(total: Paise, parts: number): Paise[] {
  if (!Number.isInteger(parts) || parts <= 0) {
    throw new MoneyError(`Number of parts must be a positive integer, got ${String(parts)}`);
  }
  if (total < 0) {
    throw new MoneyError('Cannot split a negative amount');
  }
  const base = Math.floor(total / parts);
  const shares = new Array<number>(parts).fill(base);
  const eligible = shares.map((_, index) => index);
  distributeRemainder(shares, total - base * parts, eligible);
  const result = shares as Paise[];
  assertSplitTotal(total, result);
  return result;
}

/**
 * Split `total` in proportion to integer `weights` — the "shares" split type,
 * e.g. a couple counting as 2 against a single person's 1.
 *
 * A weight of `0` excludes that member: they get nothing, and they are skipped
 * when the remainder is handed out, so they never receive a stray paisa.
 */
export function splitByShares(total: Paise, weights: readonly number[]): Paise[] {
  if (weights.length === 0) {
    throw new MoneyError('At least one share is required');
  }
  if (total < 0) {
    throw new MoneyError('Cannot split a negative amount');
  }
  for (const weight of weights) {
    if (!Number.isInteger(weight) || weight < 0) {
      throw new MoneyError(`Shares must be non-negative integers, got ${String(weight)}`);
    }
    if (weight > MAX_WEIGHT) {
      throw new MoneyError(`Shares must be at most ${MAX_WEIGHT}, got ${String(weight)}`);
    }
  }
  const totalWeight = weights.reduce((acc, weight) => acc + weight, 0);
  if (totalWeight === 0) {
    throw new MoneyError('Total shares must be greater than zero');
  }

  // Exact integer maths — see MAX_AMOUNT_PAISE for why the product cannot
  // overflow the safe-integer range.
  const shares = weights.map((weight) => Math.floor((total * weight) / totalWeight));
  const assigned = shares.reduce((acc, share) => acc + share, 0);
  const eligible = weights
    .map((weight, index) => ({ weight, index }))
    .filter((entry) => entry.weight > 0)
    .map((entry) => entry.index);

  distributeRemainder(shares, total - assigned, eligible);
  const result = shares as Paise[];
  assertSplitTotal(total, result);
  return result;
}

/** Basis points in 100% — percentages are held as integers internally. */
export const BASIS_POINTS_TOTAL = 10_000;

/**
 * Convert a percentage like `33.33` to integer basis points (`3333`).
 *
 * @throws {MoneyError} if it has more than two decimal places.
 */
function percentToBasisPoints(percent: number): number {
  if (!Number.isFinite(percent) || percent < 0) {
    throw new MoneyError(`Percentages must be non-negative numbers, got ${String(percent)}`);
  }
  const scaled = percent * 100;
  const rounded = Math.round(scaled);
  // Tolerance, because 33.33 * 100 is 3332.9999999999995 in binary floating
  // point. Anything further off than this really has 3+ decimal places.
  if (Math.abs(scaled - rounded) > 1e-6) {
    throw new MoneyError(`Percentages support at most 2 decimal places, got ${String(percent)}`);
  }
  return rounded;
}

/**
 * Split `total` by percentage.
 *
 * Percentages arrive as decimals (`33.34`, `33.33`, `33.33`) and are converted
 * to integer basis points that must add up to exactly 100%. Without that check
 * a 33/33/33 split would quietly drop 1% of the expense on the floor.
 */
export function splitByPercent(total: Paise, percents: readonly number[]): Paise[] {
  if (percents.length === 0) {
    throw new MoneyError('At least one percentage is required');
  }
  const basisPoints = percents.map(percentToBasisPoints);
  const sum = basisPoints.reduce((acc, bp) => acc + bp, 0);
  if (sum !== BASIS_POINTS_TOTAL) {
    throw new MoneyError(`Percentages must add up to 100%, got ${(sum / 100).toFixed(2)}%`);
  }
  // Once percentages are integers this is the same proportional problem as
  // shares, so there is only one rounding implementation to trust.
  return splitByShares(total, basisPoints);
}

/**
 * Check hand-entered exact amounts against the expense total.
 *
 * The "exact" split type rounds nothing — it only has to add up — so this
 * returns the signed difference for the UI to show ("₹20.00 left to assign" /
 * "₹20.00 over").
 */
export function validateExactSplit(
  total: Paise,
  amounts: readonly Paise[],
): { readonly ok: boolean; readonly difference: Paise } {
  const difference = subtractPaise(total, sumPaise(amounts));
  return { ok: difference === 0, difference };
}

/* ------------------------------------------------------------------ *
 * Formatting
 * ------------------------------------------------------------------ */

// Intl formatters are costly to construct, so build each one once.
const inrFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const inrWholeFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const decimalFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const wholeFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

/**
 * Some ICU versions put a non-breaking space between `₹` and the digits and
 * others do not. Normalising keeps both the rendered UI and the tests stable
 * across Node and browser ICU builds.
 */
function stripNonBreakingSpaces(formatted: string): string {
  return formatted.replace(/[\u00a0\u202f]/g, '');
}

export interface FormatOptions {
  /** Drop a trailing `.00` on whole-rupee amounts. Default `false`. */
  readonly compact?: boolean;
  /** Omit the `₹` symbol (for CSV columns and inputs). Default `false`. */
  readonly withoutSymbol?: boolean;
  /** Show an explicit `+` on positive amounts. Default `false`. */
  readonly signed?: boolean;
}

/**
 * Format paise in the Indian numbering system: `₹1,23,456.00`.
 *
 * Grouping is the whole point — Indian digits group in twos above the first
 * three (lakh, crore) — so this delegates to `en-IN` rather than hand-rolling
 * separators.
 */
export function formatPaise(amount: Paise, options: FormatOptions = {}): string {
  const { compact = false, withoutSymbol = false, signed = false } = options;
  const magnitude = Math.abs(amount);
  const rupees = magnitude / 100;
  const asWhole = compact && magnitude % 100 === 0;

  let body: string;
  if (withoutSymbol) {
    body = (asWhole ? wholeFormatter : decimalFormatter).format(rupees);
  } else {
    body = stripNonBreakingSpaces((asWhole ? inrWholeFormatter : inrFormatter).format(rupees));
  }

  if (amount < 0) {
    // U+2212 MINUS SIGN sits better next to a currency symbol than a hyphen.
    return `−${body}`;
  }
  return signed && amount > 0 ? `+${body}` : body;
}

/**
 * Format paise as the bare two-decimal rupee string a UPI deep link requires
 * (`am=1234.50`): no symbol, no grouping.
 */
export function formatPaiseForUpi(amount: Paise): string {
  if (amount < 0) {
    throw new MoneyError('UPI amounts must not be negative');
  }
  const rupees = Math.trunc(amount / 100);
  const fraction = amount % 100;
  return `${String(rupees)}.${String(fraction).padStart(2, '0')}`;
}

/**
 * Short form for dense UI such as group cards: `₹45.5K`, `₹1.2L`, `₹2.3Cr`.
 * Indian scale words, because that is what this audience reads fluently.
 */
export function formatPaiseShort(amount: Paise): string {
  const sign = amount < 0 ? '−' : '';
  const rupees = Math.abs(amount) / 100;

  const scaled = (value: number, suffix: string): string => {
    const text = value >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, '');
    return `${sign}₹${text}${suffix}`;
  };

  if (rupees >= 1_00_00_000) {
    return scaled(rupees / 1_00_00_000, 'Cr');
  }
  if (rupees >= 1_00_000) {
    return scaled(rupees / 1_00_000, 'L');
  }
  if (rupees >= 1_000) {
    return scaled(rupees / 1_000, 'K');
  }
  return formatPaise(amount, { compact: true });
}
