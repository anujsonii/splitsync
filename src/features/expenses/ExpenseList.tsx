import { Pencil, Receipt, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/EmptyState';
import { formatPaise } from '@/lib/money';
import type { ExpenseRow } from '@/db/types';
import { CATEGORY_META } from '@/features/expenses/categories';

/** Format `2026-12-13` as `13 Dec`, in the user's locale ordering. */
function shortDate(date: string): string {
  const parsed = new Date(`${date}T00:00:00`);
  return Number.isNaN(parsed.getTime())
    ? date
    : parsed.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

export function ExpenseList({
  expenses,
  names,
  onEdit,
  onDelete,
}: {
  readonly expenses: readonly ExpenseRow[];
  readonly names: ReadonlyMap<string, string>;
  readonly onEdit: (expense: ExpenseRow) => void;
  readonly onDelete: (expense: ExpenseRow) => void;
}) {
  if (expenses.length === 0) {
    return (
      <EmptyState
        icon={Receipt}
        title="No expenses yet"
        description="Add the first one — it saves instantly, even with no connection."
      />
    );
  }

  return (
    <ul className="divide-border border-border flex flex-col divide-y rounded-xl border">
      {expenses.map((expense) => {
        const { icon: Icon, label } = CATEGORY_META[expense.category];
        const payer = names.get(expense.paid_by_member_id) ?? 'Someone';

        return (
          <li key={expense.id} className="flex items-center gap-3 p-3">
            <span
              aria-hidden="true"
              className="bg-secondary grid size-9 shrink-0 place-items-center rounded-lg"
              title={label}
            >
              <Icon className="text-muted-foreground size-4" />
            </span>

            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{expense.description}</span>
              <span className="text-muted-foreground block text-xs">
                {payer} paid · {shortDate(expense.date)}
              </span>
            </span>

            <span className="amount shrink-0 text-sm font-medium">
              {formatPaise(expense.amount_paise, { compact: true })}
            </span>

            <span className="flex shrink-0">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Edit ${expense.description}`}
                onClick={() => {
                  onEdit(expense);
                }}
              >
                <Pencil aria-hidden="true" className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Delete ${expense.description}`}
                onClick={() => {
                  onDelete(expense);
                }}
              >
                <Trash2 aria-hidden="true" className="size-4" />
              </Button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
