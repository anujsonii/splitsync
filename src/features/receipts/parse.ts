import { ZERO_PAISE, addPaise, parseAmountToPaise, subtractPaise, type Paise } from '@/lib/money';

/**
 * Turning OCR text into a receipt.
 *
 * This is the part of the feature that decides whether it feels magical or
 * useless, and it is pure text in, structured data out — so it is a pure
 * function with a lot of tests rather than something wired into a component.
 *
 * ## What it is working with
 *
 * OCR output from a crumpled thermal till roll photographed under a
 * restaurant light. Expect missing spaces, `0`/`O` and `1`/`l` confusion,
 * lines broken in the wrong place, and the occasional line of noise from the
 * logo. The parser therefore never assumes a format; it looks for the one
 * thing receipts reliably have — a trailing amount — and classifies the text
 * to its left.
 *
 * ## Why it does not try to be clever
 *
 * Every item it gets wrong costs the user a correction, and every item it
 * *invents* costs them a wrong bill. So the bias is toward under-detection:
 * when a line is ambiguous it is dropped rather than guessed at, and the UI
 * presents everything as an editable list that the user confirms. The parser's
 * job is to save typing, not to be trusted.
 */

/** A line the parser believes is a purchased item. */
export interface ReceiptItem {
  /** What the line said, tidied but not rewritten. */
  readonly name: string;
  /** Unit count when the line stated one, e.g. `2 x Dosa`. */
  readonly quantity: number;
  /** Line total — quantity included, not the unit price. */
  readonly amount: Paise;
}

export interface ParsedReceipt {
  readonly items: readonly ReceiptItem[];
  /** The printed total, when one was found. */
  readonly total: Paise | null;
  /** Taxes and service charges, summed. */
  readonly tax: Paise;
  /** Discounts, as a positive number to be subtracted. */
  readonly discount: Paise;
  /** The printed subtotal, when one was found. */
  readonly subtotal: Paise | null;
  /** Lines the parser could not place, kept for the "raw text" view. */
  readonly unparsed: readonly string[];
}

export const EMPTY_RECEIPT: ParsedReceipt = {
  items: [],
  total: null,
  tax: ZERO_PAISE,
  discount: ZERO_PAISE,
  subtotal: null,
  unparsed: [],
};

/**
 * Words that mean a line is not an item.
 *
 * Matched on a normalised, space-stripped form, because OCR frequently loses
 * the space in "SUB TOTAL" or adds one inside "T OTAL".
 */
const TOTAL_WORDS = [
  'grandtotal',
  'nettotal',
  'totalamount',
  'amountpayable',
  'billtotal',
  'total',
];
const SUBTOTAL_WORDS = ['subtotal', 'itemtotal', 'grosstotal', 'netamount'];
const TAX_WORDS = [
  'cgst',
  'sgst',
  'igst',
  'ugst',
  'gst',
  'vat',
  'servicecharge',
  'servicetax',
  'servicechrg',
  'tax',
  'cess',
];
const DISCOUNT_WORDS = ['discount', 'disc', 'coupon', 'offer', 'savings', 'promo'];
/** Lines that carry an amount but are not part of what was bought. */
const IGNORE_WORDS = [
  'cash',
  'change',
  'card',
  'upi',
  'paid',
  'tendered',
  'balance',
  'roundoff',
  'rounding',
  'gstin',
  'invoice',
  'bill',
  'table',
  'qty',
  'rate',
  'amount',
  'phone',
  'tel',
  'mobile',
  'date',
  'time',
];

/**
 * Digit-for-letter substitutions OCR makes constantly on thermal print.
 *
 * Applied for keyword matching only — never to a name shown to the user, and
 * never to an amount, where turning a `0` into an `o` would be a disaster.
 * Its whole job is that `SUBT0TAL` still reads as a subtotal.
 */
const CONFUSABLE_DIGITS: Readonly<Record<string, string>> = {
  0: 'o',
  1: 'l',
  5: 's',
  8: 'b',
};

/** Collapse to lowercase letters only, so keyword matching survives OCR noise. */
function keyOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[01458]/g, (digit) => CONFUSABLE_DIGITS[digit] ?? digit)
    .replace(/[^a-z]/g, '');
}

function containsWord(key: string, words: readonly string[]): boolean {
  return words.some((word) => key.includes(word));
}

/**
 * Pull the trailing amount off a line.
 *
 * Anchored to the end because that is the one layout convention receipts
 * actually keep. A leading number is usually a quantity or an item code, and
 * treating it as the price is the single most damaging mistake this parser
 * could make.
 */
const TRAILING_AMOUNT =
  /(?:^|[\s:>])(?:(?:rs|inr|₹)\.?\s*)?(\d{1,3}(?:,\d{2,3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:\/-|-)?\s*$/i;

/** `2 x Paneer Tikka`, `2x Dosa`, `3 Samosa`, `Dosa x2`. */
const LEADING_QUANTITY = /^(\d{1,3})\s*(?:x|\*|×)?\s+(.*)$/i;
const TRAILING_QUANTITY = /^(.*?)\s*(?:x|\*|×)\s*(\d{1,3})$/i;

/**
 * A bare count left behind by a `Qty` column, as in `Dosa    2    120.00`.
 *
 * Two or more spaces are required. With one space the number is far more
 * likely to be part of the name — `Pizza 12` inch, `Thums Up 300` — and
 * wrongly stripping it would rename the item rather than merely miscount it.
 */
const COLUMN_QUANTITY = /^(.*?\p{L})\s{2,}(\d{1,2})$/u;

/**
 * Tax lines usually print their rate, e.g. `CGST 2.5% 22.50`.
 *
 * The rate has to be stripped before the amount is read, or `2.5` would be
 * taken as the amount on a line whose real amount is `22.50`.
 */
const RATE_SUFFIX = /\d{1,2}(?:\.\d{1,2})?\s*%/g;

interface LineAmount {
  readonly label: string;
  readonly amount: Paise;
}

/** Split a line into "everything before the amount" and the amount. */
function splitAmount(line: string): LineAmount | null {
  const match = TRAILING_AMOUNT.exec(line);
  if (match === null) {
    return null;
  }
  const raw = match[1];
  if (raw === undefined) {
    return null;
  }

  // A European-style decimal comma (`12,50`) is normalised to a point, but a
  // thousands comma (`1,250`) must not be: both appear on Indian receipts, and
  // the giveaway is how many digits follow the last comma.
  const normalised =
    /,\d{2}$/.test(raw) && !/[.]/.test(raw) ? raw.replace(/,(\d{2})$/, '.$1') : raw;

  const parsed = parseAmountToPaise(normalised);
  if (!parsed.ok) {
    return null;
  }

  const label = line.slice(0, match.index).trim();
  return { label, amount: parsed.value };
}

/** Tidy an item name without rewriting what the receipt said. */
function cleanName(text: string): string {
  return text
    .replace(/[.·•_]{2,}/g, ' ')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N})%]+$/u, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function readQuantity(label: string): { name: string; quantity: number } {
  const leading = LEADING_QUANTITY.exec(label);
  if (leading !== null) {
    const count = Number.parseInt(leading[1] ?? '', 10);
    const rest = cleanName(leading[2] ?? '');
    // A bare number followed by nothing meaningful is an item code, not a
    // quantity, so the line keeps its original text.
    if (rest.length > 1 && count > 0) {
      return { name: rest, quantity: count };
    }
  }

  const trailing = TRAILING_QUANTITY.exec(label);
  if (trailing !== null) {
    const count = Number.parseInt(trailing[2] ?? '', 10);
    const rest = cleanName(trailing[1] ?? '');
    if (rest.length > 1 && count > 0) {
      return { name: rest, quantity: count };
    }
  }

  const column = COLUMN_QUANTITY.exec(label);
  if (column !== null) {
    const count = Number.parseInt(column[2] ?? '', 10);
    const rest = cleanName(column[1] ?? '');
    if (rest.length > 1 && count > 0) {
      return { name: rest, quantity: count };
    }
  }

  return { name: cleanName(label), quantity: 1 };
}

/**
 * Is this plausibly the name of something you can buy?
 *
 * Requires at least two letters. A label of digits and punctuation is an item
 * code, a date or OCR noise, and admitting it would put a line called `12/04`
 * on the user's bill.
 */
function looksLikeItemName(name: string): boolean {
  const letters = name.replace(/[^\p{L}]/gu, '');
  return letters.length >= 2;
}

/**
 * Parse OCR text into a receipt.
 *
 * Classification is ordered most specific first: a line reading
 * `TOTAL TAX 40.00` is a tax line, not the grand total, so tax is tested
 * before total.
 */
export function parseReceipt(text: string): ParsedReceipt {
  const items: ReceiptItem[] = [];
  const unparsed: string[] = [];
  let total: Paise | null = null;
  let subtotal: Paise | null = null;
  let tax: Paise = ZERO_PAISE;
  let discount: Paise = ZERO_PAISE;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') {
      continue;
    }

    const key = keyOf(line);
    const isTax = containsWord(key, TAX_WORDS);

    // Strip a printed rate before reading the amount, but only on tax lines —
    // elsewhere a `%` is part of the product name ("20% Off Combo").
    const forAmount = isTax ? line.replace(RATE_SUFFIX, ' ') : line;
    const split = splitAmount(forAmount);

    if (split === null) {
      unparsed.push(line);
      continue;
    }

    const labelKey = keyOf(split.label);

    if (isTax) {
      tax = addPaise(tax, split.amount);
      continue;
    }
    if (containsWord(labelKey, DISCOUNT_WORDS)) {
      discount = addPaise(discount, split.amount);
      continue;
    }
    if (containsWord(labelKey, SUBTOTAL_WORDS)) {
      subtotal = split.amount;
      continue;
    }
    if (containsWord(labelKey, TOTAL_WORDS)) {
      // The last total wins: receipts often print a running total and then the
      // payable amount, and the payable one comes last.
      total = split.amount;
      continue;
    }
    if (containsWord(labelKey, IGNORE_WORDS)) {
      unparsed.push(line);
      continue;
    }

    const { name, quantity } = readQuantity(split.label);
    if (!looksLikeItemName(name)) {
      unparsed.push(line);
      continue;
    }

    items.push({ name, quantity, amount: split.amount });
  }

  return { items, total, tax, discount, subtotal, unparsed };
}

/**
 * The amount the expense should be created for.
 *
 * Prefers the printed total, because that is what was actually charged and it
 * accounts for rounding the parser cannot see. Falls back to reconstructing it
 * only when no total was found.
 */
export function receiptTotal(receipt: ParsedReceipt): Paise {
  if (receipt.total !== null) {
    return receipt.total;
  }
  const base = receipt.subtotal ?? sumItems(receipt.items);
  return subtractPaise(addPaise(base, receipt.tax), receipt.discount);
}

export function sumItems(items: readonly ReceiptItem[]): Paise {
  let sum: Paise = ZERO_PAISE;
  for (const item of items) {
    sum = addPaise(sum, item.amount);
  }
  return sum;
}

/**
 * How far the parsed items are from the printed total.
 *
 * Shown to the user rather than hidden, because a mismatch means a line was
 * missed or misread — and they are the only one who can see the paper.
 */
export function reconciliation(receipt: ParsedReceipt): {
  readonly expected: Paise;
  readonly itemised: Paise;
  readonly difference: Paise;
  readonly balanced: boolean;
} {
  const expected = receiptTotal(receipt);
  const itemised = subtractPaise(addPaise(sumItems(receipt.items), receipt.tax), receipt.discount);
  const difference = subtractPaise(expected, itemised);
  return { expected, itemised, difference, balanced: difference === ZERO_PAISE };
}
