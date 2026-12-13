import { formatPaise, paiseToRupees, type Paise } from '@/lib/money';
import type { ExpenseRow, ExpenseSplitRow, SettlementRow } from '@/db/types';

/**
 * CSV export.
 *
 * The point of this feature is that the data is the user's, not the app's:
 * somebody who wants their group's expenses in a spreadsheet, or who is
 * leaving for another app, should be able to take them. So the output is
 * deliberately plain — no cleverness, one row per thing that happened, and
 * amounts in rupees rather than paise because the destination is a
 * spreadsheet a person will read.
 */

/**
 * Characters that make a spreadsheet treat a cell as a formula.
 *
 * This is the part of CSV export that is a security problem rather than a
 * formatting one. A group member can name an expense `=HYPERLINK(...)` or
 * `=cmd|...`, and when somebody else opens the export in Excel or LibreOffice
 * the cell is *executed*, not displayed — a path from "typed a description in
 * a shared group" to running something on another person's machine.
 *
 * The fix is to make the dangerous character no longer leading. A leading
 * apostrophe is the conventional choice: spreadsheets read it as "treat this
 * as text" and hide it, so the cell still displays what the user typed.
 */
const FORMULA_TRIGGERS = ['=', '+', '-', '@', '\t', '\r'];

/** Escape one value for CSV, including neutralising formula injection. */
export function escapeCell(value: string): string {
  const neutralised = FORMULA_TRIGGERS.some((trigger) => value.startsWith(trigger))
    ? `'${value}`
    : value;

  // Quote when the value contains a delimiter, a quote or a newline; double
  // any internal quotes. This is RFC 4180.
  if (/[",\n\r]/.test(neutralised)) {
    return `"${neutralised.replace(/"/g, '""')}"`;
  }
  return neutralised;
}

export function toCsv(rows: readonly (readonly string[])[]): string {
  // CRLF, because that is what RFC 4180 specifies and what Excel on Windows
  // expects; every other tool accepts it.
  return rows.map((row) => row.map(escapeCell).join(',')).join('\r\n');
}

/**
 * Amounts are written as plain decimal rupees, not formatted.
 *
 * `₹1,23,456.00` is right for a screen and useless in a spreadsheet: the
 * grouping and the symbol stop it being a number, so no column can be summed.
 */
function rupees(amount: Paise): string {
  return paiseToRupees(amount).toFixed(2);
}

export interface ExportInput {
  readonly groupName: string;
  readonly expenses: readonly ExpenseRow[];
  readonly splits: readonly ExpenseSplitRow[];
  readonly settlements: readonly SettlementRow[];
  /** Member id to display name. */
  readonly names: ReadonlyMap<string, string>;
}

const EXPENSE_HEADER = [
  'Date',
  'Type',
  'Description',
  'Category',
  'Paid by',
  'Amount (INR)',
  'Split type',
  'Member',
  'Member share (INR)',
] as const;

/**
 * One row per *split*, not per expense.
 *
 * An expense with four people in it becomes four rows. That is the shape a
 * spreadsheet can actually work with: filter by member, pivot by category,
 * sum a column. One row per expense with the shares crammed into a single
 * cell would look tidier and be unusable.
 */
export function expensesToCsv({ expenses, splits, settlements, names }: ExportInput): string {
  const nameOf = (memberId: string): string => names.get(memberId) ?? 'Unknown member';
  const byExpense = new Map<string, ExpenseSplitRow[]>();
  for (const split of splits) {
    if (split.deleted === 1) {
      continue;
    }
    const list = byExpense.get(split.expense_id);
    if (list === undefined) {
      byExpense.set(split.expense_id, [split]);
    } else {
      list.push(split);
    }
  }

  const rows: string[][] = [[...EXPENSE_HEADER]];

  for (const expense of expenses) {
    if (expense.deleted === 1) {
      continue;
    }
    const expenseSplits = byExpense.get(expense.id) ?? [];
    if (expenseSplits.length === 0) {
      // Still exported, with an empty member column: an expense with no splits
      // is a data problem, and hiding it from the export would hide the
      // problem too.
      rows.push([
        expense.date,
        'Expense',
        expense.description,
        expense.category,
        nameOf(expense.paid_by_member_id),
        rupees(expense.amount_paise),
        expense.split_type,
        '',
        '',
      ]);
      continue;
    }
    for (const split of expenseSplits) {
      rows.push([
        expense.date,
        'Expense',
        expense.description,
        expense.category,
        nameOf(expense.paid_by_member_id),
        rupees(expense.amount_paise),
        expense.split_type,
        nameOf(split.member_id),
        rupees(split.amount_paise),
      ]);
    }
  }

  for (const settlement of settlements) {
    if (settlement.deleted === 1) {
      continue;
    }
    rows.push([
      settlement.created_at.slice(0, 10),
      'Settlement',
      settlement.note ??
        `${nameOf(settlement.from_member_id)} paid ${nameOf(settlement.to_member_id)}`,
      settlement.method,
      nameOf(settlement.from_member_id),
      rupees(settlement.amount_paise),
      '',
      nameOf(settlement.to_member_id),
      rupees(settlement.amount_paise),
    ]);
  }

  return toCsv(rows);
}

/** A per-person summary sheet, for the common "what do I owe" question. */
export function balancesToCsv(
  balances: readonly { readonly member_id: string; readonly net_paise: Paise }[],
  names: ReadonlyMap<string, string>,
): string {
  const rows: string[][] = [['Member', 'Net (INR)', 'Status']];
  for (const balance of balances) {
    const status = balance.net_paise > 0 ? 'Is owed' : balance.net_paise < 0 ? 'Owes' : 'Settled';
    rows.push([
      names.get(balance.member_id) ?? 'Unknown member',
      rupees(balance.net_paise),
      status,
    ]);
  }
  return toCsv(rows);
}

/**
 * A filename that sorts chronologically and survives every filesystem.
 *
 * Group names contain emoji, slashes and spaces; a date first means a folder
 * of exports is in order without being sorted.
 */
export function exportFilename(groupName: string, now: Date = new Date()): string {
  const date = now.toISOString().slice(0, 10);
  const slug =
    groupName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'group';
  return `splitsync-${slug}-${date}.csv`;
}

/**
 * Hand a string to the browser as a file download.
 *
 * A Blob and an object URL, not a `data:` URI: data URIs are size-limited in
 * some browsers and a long export would be silently truncated.
 */
export function downloadCsv(filename: string, contents: string): void {
  // The BOM is for Excel. Without it, Excel on Windows reads UTF-8 as the
  // local code page and every rupee sign and emoji in the file is mangled.
  const blob = new Blob([`\uFEFF${contents}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked on the next tick: revoking synchronously can cancel the download
  // in some browsers before it has started reading the blob.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

/** Human-readable size, for the "Export (12 KB)" affordance. */
export function describeSize(contents: string): string {
  const bytes = new TextEncoder().encode(contents).length;
  if (bytes < 1_024) {
    return `${String(bytes)} B`;
  }
  return `${(bytes / 1_024).toFixed(1)} KB`;
}

/** Re-exported for the UI, which shows the total alongside the button. */
export { formatPaise };
