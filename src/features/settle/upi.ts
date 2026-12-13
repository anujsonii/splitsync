import { formatPaiseForUpi, type Paise } from '@/lib/money';
import { upiIdSchema } from '@/lib/schemas';

/**
 * UPI deep links.
 *
 * A UPI link is a `upi://pay` URI that any UPI app — GPay, PhonePe, Paytm,
 * BHIM — registers for. Opening one hands the payment details to the app the
 * user picks; the app does the rest.
 *
 * ## What this cannot do
 *
 * It cannot confirm the payment happened. There is no callback, no webhook and
 * no status we can read: the link is strictly one-way. The app therefore
 * records a settlement only when the user says they paid, and the UI says so
 * plainly instead of implying verification it cannot perform.
 */

export interface UpiLinkParams {
  /** Payee VPA, e.g. `asha@okaxis`. */
  readonly payeeUpiId: string;
  readonly payeeName: string;
  readonly amount: Paise;
  readonly note?: string;
}

export class UpiLinkError extends Error {
  override readonly name = 'UpiLinkError';
}

/**
 * The transaction note is shown in the payer's UPI app and is tightly
 * constrained by the spec; most apps reject or silently truncate anything
 * long or punctuated.
 */
const NOTE_MAX_LENGTH = 50;

function sanitizeNote(note: string): string {
  return note
    .replace(/[^\w\s&.,'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NOTE_MAX_LENGTH);
}

function sanitizeName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, 50);
}

/**
 * Build a `upi://pay` link.
 *
 * @throws {UpiLinkError} if the VPA is malformed or the amount is not payable.
 */
export function buildUpiLink({ payeeUpiId, payeeName, amount, note }: UpiLinkParams): string {
  const parsedUpi = upiIdSchema.safeParse(payeeUpiId);
  if (!parsedUpi.success) {
    throw new UpiLinkError(parsedUpi.error.issues[0]?.message ?? 'Invalid UPI ID');
  }
  if (amount <= 0) {
    throw new UpiLinkError('Enter an amount greater than ₹0 to pay');
  }

  const name = sanitizeName(payeeName);
  if (name === '') {
    throw new UpiLinkError('The payee needs a name');
  }

  // Built by hand rather than with URLSearchParams: that encodes spaces as
  // "+", which several UPI apps show literally in the payee name.
  const params = [
    `pa=${encodeURIComponent(parsedUpi.data)}`,
    `pn=${encodeURIComponent(name)}`,
    `am=${formatPaiseForUpi(amount)}`,
    'cu=INR',
  ];

  const cleanNote = note === undefined ? '' : sanitizeNote(note);
  if (cleanNote !== '') {
    params.push(`tn=${encodeURIComponent(cleanNote)}`);
  }

  return `upi://pay?${params.join('&')}`;
}

/** Whether a VPA is well-formed, for enabling the pay button. */
export function isValidUpiId(value: string): boolean {
  return upiIdSchema.safeParse(value).success;
}

/**
 * Whether this device can plausibly open a `upi://` link.
 *
 * A desktop browser will do nothing with it, so the UI shows a QR code there
 * instead and lets the user scan it with their phone. Detection is by input
 * modality rather than user-agent string: a coarse pointer with touch is a
 * far better proxy for "this is a phone" than parsing UA strings, which lie.
 */
export function canOpenUpiLinks(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
  const hasTouch = navigator.maxTouchPoints > 0;
  return coarsePointer && hasTouch;
}

/** A readable note for a settlement between two people. */
export function defaultSettlementNote(groupName: string): string {
  return sanitizeNote(`${groupName} settle up`);
}
