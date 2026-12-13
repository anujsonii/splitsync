import type { ExpenseRow, ExpenseSplitRow, SplitType } from '@/db/types';
import { newId } from '@/lib/ids';
import { sumPaise, type Paise } from '@/lib/money';
import { expenseFormSchema, type ExpenseFormInput } from '@/lib/schemas';
import { applyWrites, rowWrite, type RowWrite, type WriteContext } from '@/db/write';
import type { MemberSplit } from '@/features/expenses/splits';

/**
 * Expense repository.
 *
 * The invariant this file exists to protect: **the splits of an expense sum to
 * exactly the expense amount**. It is checked here, at the write boundary,
 * rather than trusted from the caller — the UI computes splits with
 * `computeSplits`, but a bug there, a future importer, or the Phase 6 receipt
 * flow must not be able to persist a group whose balances do not add up.
 */

export class ExpenseValidationError extends Error {
  override readonly name = 'ExpenseValidationError';
}

function assertSplitsBalance(amount: Paise, splits: readonly MemberSplit[]): void {
  if (splits.length === 0) {
    throw new ExpenseValidationError('An expense needs at least one person to split with');
  }
  const total = sumPaise(splits.map((split) => split.amount_paise));
  if (total !== amount) {
    throw new ExpenseValidationError(
      `Splits must add up to the expense amount: got ${String(total)} paise, expected ${String(amount)} paise`,
    );
  }
  const seen = new Set<string>();
  for (const split of splits) {
    if (seen.has(split.member_id)) {
      throw new ExpenseValidationError('A member cannot appear twice in one split');
    }
    seen.add(split.member_id);
  }
}

export interface SaveExpenseInput {
  readonly form: ExpenseFormInput;
  readonly splits: readonly MemberSplit[];
}

export async function createExpense(
  ctx: WriteContext,
  groupId: string,
  { form, splits }: SaveExpenseInput,
): Promise<ExpenseRow> {
  const parsed = expenseFormSchema.parse(form);
  assertSplitsBalance(parsed.amount, splits);

  const now = ctx.now().toISOString();
  const expense: ExpenseRow = {
    id: newId(),
    group_id: groupId,
    description: parsed.description,
    amount_paise: parsed.amount,
    currency: 'INR',
    paid_by_member_id: parsed.paid_by_member_id,
    split_type: parsed.split_type,
    date: parsed.date,
    category: parsed.category,
    receipt_image: null,
    created_by: ctx.userId,
    created_at: now,
    hlc: '',
    updated_by: ctx.userId,
    updated_at: now,
    deleted: 0,
  };

  const { hlc: _hlc, ...expenseFields } = expense;
  const writes: RowWrite[] = [rowWrite('expenses', expense.id, groupId, expenseFields)];

  for (const split of splits) {
    const row: ExpenseSplitRow = {
      id: newId(),
      expense_id: expense.id,
      group_id: groupId,
      member_id: split.member_id,
      amount_paise: split.amount_paise,
      hlc: '',
      updated_by: ctx.userId,
      updated_at: now,
      deleted: 0,
    };
    const { hlc: _splitHlc, ...splitFields } = row;
    writes.push(rowWrite('expense_splits', row.id, groupId, splitFields));
  }

  await applyWrites(ctx, writes);
  return expense;
}

/**
 * Update an expense and replace its splits.
 *
 * Splits are rewritten wholesale — old rows tombstoned, new ones created —
 * rather than diffed. Trying to match old splits to new ones across a change
 * of split type (equal → percent, with a member added) is guesswork, and
 * getting it wrong breaks the sum invariant. Tombstone-and-replace is
 * unambiguous, and the operations it generates merge cleanly.
 */
export async function updateExpense(
  ctx: WriteContext,
  expenseId: string,
  { form, splits }: SaveExpenseInput,
): Promise<void> {
  const existing = await ctx.db.expenses.get(expenseId);
  if (existing === undefined) {
    throw new ExpenseValidationError('That expense no longer exists');
  }
  const parsed = expenseFormSchema.parse(form);
  assertSplitsBalance(parsed.amount, splits);

  const groupId = existing.group_id;
  const now = ctx.now().toISOString();
  const previousSplits = await ctx.db.expense_splits
    .where({ expense_id: expenseId })
    .filter((split) => split.deleted === 0)
    .toArray();

  const writes: RowWrite[] = [
    rowWrite('expenses', expenseId, groupId, {
      description: parsed.description,
      amount_paise: parsed.amount,
      paid_by_member_id: parsed.paid_by_member_id,
      split_type: parsed.split_type,
      date: parsed.date,
      category: parsed.category,
    }),
    ...previousSplits.map((split) => rowWrite('expense_splits', split.id, groupId, { deleted: 1 })),
  ];

  for (const split of splits) {
    const row: ExpenseSplitRow = {
      id: newId(),
      expense_id: expenseId,
      group_id: groupId,
      member_id: split.member_id,
      amount_paise: split.amount_paise,
      hlc: '',
      updated_by: ctx.userId,
      updated_at: now,
      deleted: 0,
    };
    const { hlc: _hlc, ...fields } = row;
    writes.push(rowWrite('expense_splits', row.id, groupId, fields));
  }

  await applyWrites(ctx, writes);
}

/** Soft-delete an expense and its splits together. */
export async function deleteExpense(ctx: WriteContext, expenseId: string): Promise<void> {
  const expense = await ctx.db.expenses.get(expenseId);
  if (expense === undefined) {
    return;
  }
  const splits = await ctx.db.expense_splits.where({ expense_id: expenseId }).toArray();

  await applyWrites(ctx, [
    rowWrite('expenses', expenseId, expense.group_id, { deleted: 1 }),
    ...splits.map((split) =>
      rowWrite('expense_splits', split.id, expense.group_id, { deleted: 1 }),
    ),
  ]);
}

/** Split type of an expense, for re-opening the editor in the right mode. */
export function splitTypeOf(expense: ExpenseRow): SplitType {
  return expense.split_type;
}
