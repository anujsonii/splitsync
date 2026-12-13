import { z } from 'zod';
import { EXPENSE_CATEGORIES, SETTLEMENT_METHODS, SPLIT_TYPES } from '@/db/types';
import { MAX_AMOUNT_PAISE, parseAmountToPaise, type Paise } from '@/lib/money';

/**
 * Validation schemas.
 *
 * These guard the *repository boundary*: anything written to the database goes
 * through one of these first. The UI gets the same messages, so a form and a
 * direct repository call cannot disagree about what is valid.
 */

/** Trimmed, non-empty, length-bounded text. */
const text = (field: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${field} is required`)
    .max(max, `${field} must be at most ${String(max)} characters`);

/**
 * An amount typed by a human, validated and converted to integer paise in one
 * step, so a form never holds a half-validated number.
 */
export const amountInputSchema = z.string().transform((value, ctx): Paise => {
  const result = parseAmountToPaise(value);
  if (!result.ok) {
    ctx.addIssue({ code: 'custom', message: result.error });
    return 0 as Paise;
  }
  if (result.value === 0) {
    ctx.addIssue({ code: 'custom', message: 'Amount must be more than ₹0' });
  }
  return result.value;
});

/** An amount already in paise (from the database or a computation). */
export const paiseSchema = z
  .number()
  .int('Amounts must be whole paise')
  .min(0, 'Amount cannot be negative')
  .max(MAX_AMOUNT_PAISE, 'That amount is too large') as unknown as z.ZodType<Paise>;

/**
 * UPI virtual payment address, e.g. `asha@okaxis`, `9876543210@paytm`.
 *
 * NPCI allows letters, digits, dot, hyphen and underscore in the handle, then
 * `@`, then an alphabetic PSP handle. This cannot tell a *valid* VPA from an
 * *existing* one — only the payer's UPI app can — so it is deliberately
 * permissive about everything except shape.
 */
export const upiIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9][a-z0-9._-]{1,63}@[a-z]{2,64}$/,
    'Enter a UPI ID like name@okaxis or 9876543210@paytm',
  );

export const emailSchema = z.string().trim().toLowerCase().email('Enter a valid email address');

/** A single emoji (allowing joined sequences such as flags and families). */
export const emojiSchema = z
  .string()
  .trim()
  .min(1, 'Pick an emoji')
  .max(8, 'Use a single emoji')
  .refine((value) => /\p{Extended_Pictographic}/u.test(value), 'Use a single emoji');

/** Calendar date, `YYYY-MM-DD`. Not an instant: a spend happens on a day. */
export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a date as YYYY-MM-DD')
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), 'That date does not exist');

export const createGroupSchema = z.object({
  name: text('Group name', 60),
  emoji: emojiSchema,
});
export type CreateGroupInput = z.infer<typeof createGroupSchema>;

export const renameGroupSchema = createGroupSchema
  .partial()
  .refine((value) => value.name !== undefined || value.emoji !== undefined, 'Nothing to change');

/**
 * Adding a member: either a guest (name only) or an invited account (email).
 *
 * Modelled as a union rather than two optional fields so "neither" and "both"
 * are unrepresentable rather than merely discouraged.
 */
export const addMemberSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('guest'), name: text('Name', 40) }),
  z.object({ kind: z.literal('invite'), email: emailSchema, name: text('Name', 40).optional() }),
]);
export type AddMemberInput = z.infer<typeof addMemberSchema>;

export const splitTypeSchema = z.enum(SPLIT_TYPES);
export const categorySchema = z.enum(EXPENSE_CATEGORIES);
export const settlementMethodSchema = z.enum(SETTLEMENT_METHODS);

/**
 * An expense as the form holds it.
 *
 * The per-member split values stay raw strings here — validating that they add
 * up needs the parsed total, so it happens in `computeSplits`, which can
 * report *how far off* the user is rather than just "invalid".
 */
export const expenseFormSchema = z.object({
  description: text('Description', 100),
  amount: amountInputSchema,
  paid_by_member_id: z.string().min(1, 'Choose who paid'),
  split_type: splitTypeSchema,
  category: categorySchema,
  date: dateSchema,
});
export type ExpenseFormInput = z.input<typeof expenseFormSchema>;
export type ExpenseFormOutput = z.output<typeof expenseFormSchema>;

export const profileSchema = z.object({
  name: text('Your name', 40),
  email: emailSchema.optional().or(z.literal('')),
  upi_id: upiIdSchema.optional().or(z.literal('')),
});
export type ProfileInput = z.infer<typeof profileSchema>;
