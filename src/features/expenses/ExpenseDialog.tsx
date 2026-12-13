import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  EXPENSE_CATEGORIES,
  type ExpenseCategory,
  type ExpenseRow,
  type SplitType,
} from '@/db/types';
import { parseAmountToPaise, ZERO_PAISE, type Paise } from '@/lib/money';
import { expenseFormSchema } from '@/lib/schemas';
import { createExpense, updateExpense } from '@/db/repositories/expenses';
import { listSplitsForExpense } from '@/db/queries';
import { db } from '@/db/db';
import { useWriteContext } from '@/hooks/useWriteContext';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { CATEGORY_META } from '@/features/expenses/categories';
import { SplitEditor } from '@/features/expenses/SplitEditor';
import {
  computeSplits,
  suggestSplitValues,
  type SplitParticipant,
} from '@/features/expenses/splits';

/**
 * Add or edit an expense.
 *
 * The form holds raw strings and derives everything else on render — parsed
 * total, computed splits, validity. There is no second copy of the split
 * amounts to keep in step, so the preview the user sees and the rows that get
 * saved come from the same call.
 *
 * The body is a separate component mounted only while the dialog is open, and
 * keyed by expense id. Remounting is how the form resets: an effect that
 * copied props into state on open would re-render twice and, worse, could
 * overwrite what the user had already typed.
 */

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export interface ExpenseDialogProps {
  readonly groupId: string;
  readonly memberIds: readonly string[];
  readonly names: ReadonlyMap<string, string>;
  /** The expense being edited; explicitly undefined when adding a new one. */
  readonly expense?: ExpenseRow | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function ExpenseDialog({
  groupId,
  memberIds,
  names,
  expense,
  open,
  onOpenChange,
}: ExpenseDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        {open && (
          <ExpenseForm
            key={expense?.id ?? 'new'}
            groupId={groupId}
            memberIds={memberIds}
            names={names}
            expense={expense}
            onClose={() => {
              onOpenChange(false);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ExpenseForm({
  groupId,
  memberIds,
  names,
  expense,
  onClose,
}: {
  readonly groupId: string;
  readonly memberIds: readonly string[];
  readonly names: ReadonlyMap<string, string>;
  readonly expense: ExpenseRow | undefined;
  readonly onClose: () => void;
}) {
  const ctx = useWriteContext();
  const { pending, run } = useAsyncAction();
  const isEdit = expense !== undefined;

  // Initialised once per mount; the dialog remounts this component per expense.
  const [description, setDescription] = useState(expense?.description ?? '');
  const [amount, setAmount] = useState(
    expense === undefined ? '' : (expense.amount_paise / 100).toFixed(2),
  );
  const [paidBy, setPaidBy] = useState(expense?.paid_by_member_id ?? memberIds[0] ?? '');
  const [category, setCategory] = useState<ExpenseCategory>(expense?.category ?? 'food');
  const [date, setDate] = useState(expense?.date ?? today());
  const [splitType, setSplitType] = useState<SplitType>(expense?.split_type ?? 'equal');
  const [participants, setParticipants] = useState<readonly SplitParticipant[]>(() =>
    memberIds.map((memberId) => ({ memberId, included: true, value: '' })),
  );
  const [formError, setFormError] = useState<string | null>(null);

  // Existing splits live in another table, so they have to be fetched. State is
  // set from the promise callback, not synchronously in the effect body.
  useEffect(() => {
    if (expense === undefined) {
      return;
    }
    let active = true;
    void listSplitsForExpense(expense.id, db).then((splits) => {
      if (!active) {
        return;
      }
      const byMember = new Map(splits.map((split) => [split.member_id, split.amount_paise]));
      setParticipants(
        memberIds.map((memberId) => {
          const share = byMember.get(memberId);
          const exact = expense.split_type === 'exact' || expense.split_type === 'itemized';
          return {
            memberId,
            included: share !== undefined,
            // Exact-style splits reopen with their stored amounts; equal,
            // percent and shares are recomputed from the total instead.
            value: share !== undefined && exact ? (share / 100).toFixed(2) : '',
          };
        }),
      );
    });
    return () => {
      active = false;
    };
  }, [expense, memberIds]);

  const total: Paise = useMemo(() => {
    const parsed = parseAmountToPaise(amount);
    return parsed.ok ? parsed.value : ZERO_PAISE;
  }, [amount]);

  const computation = useMemo(
    () => computeSplits({ total, splitType, participants }),
    [total, splitType, participants],
  );

  const updateParticipant = (memberId: string, patch: Partial<SplitParticipant>) => {
    setParticipants((current) =>
      current.map((participant) =>
        participant.memberId === memberId ? { ...participant, ...patch } : participant,
      ),
    );
  };

  const changeSplitType = (next: SplitType) => {
    setSplitType(next);
    // Seed sensible values, so switching to "exact" does not blank the form.
    setParticipants((current) => suggestSplitValues(next, total, current));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (ctx === null) {
      return;
    }

    const form = {
      description,
      amount,
      paid_by_member_id: paidBy,
      split_type: splitType,
      category,
      date,
    };
    const parsed = expenseFormSchema.safeParse(form);
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? 'Check the details above');
      return;
    }
    if (!computation.valid) {
      setFormError(computation.error ?? 'The shares must add up to the total');
      return;
    }
    setFormError(null);

    const ok = await run(
      async () => {
        if (expense === undefined) {
          await createExpense(ctx, groupId, { form, splits: computation.splits });
        } else {
          await updateExpense(ctx, expense.id, { form, splits: computation.splits });
        }
      },
      expense === undefined ? 'Expense added' : 'Expense updated',
    );

    if (ok) {
      onClose();
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <DialogHeader>
        <DialogTitle>{isEdit ? 'Edit expense' : 'Add expense'}</DialogTitle>
        <DialogDescription>
          Saved on this device straight away, with or without a connection.
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-4 py-5">
        <div className="flex flex-col gap-2">
          <Label htmlFor="expense-description">Description</Label>
          <Input
            id="expense-description"
            value={description}
            placeholder="Dinner at Pind"
            maxLength={100}
            autoComplete="off"
            onChange={(event) => {
              setDescription(event.target.value);
            }}
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-2">
            <Label htmlFor="expense-amount">Amount</Label>
            <Input
              id="expense-amount"
              value={amount}
              inputMode="decimal"
              placeholder="1,250.50"
              autoComplete="off"
              onChange={(event) => {
                setAmount(event.target.value);
              }}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="expense-date">Date</Label>
            <Input
              id="expense-date"
              type="date"
              value={date}
              onChange={(event) => {
                setDate(event.target.value);
              }}
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-2">
            <Label htmlFor="expense-paid-by">Paid by</Label>
            <Select value={paidBy} onValueChange={setPaidBy}>
              <SelectTrigger id="expense-paid-by">
                <SelectValue placeholder="Who paid?" />
              </SelectTrigger>
              <SelectContent>
                {memberIds.map((memberId) => (
                  <SelectItem key={memberId} value={memberId}>
                    {names.get(memberId) ?? 'Member'}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="expense-category">Category</Label>
            <Select
              value={category}
              onValueChange={(value) => {
                setCategory(value as ExpenseCategory);
              }}
            >
              <SelectTrigger id="expense-category">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPENSE_CATEGORIES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {CATEGORY_META[value].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <SplitEditor
          splitType={splitType}
          participants={participants}
          names={names}
          computation={computation}
          total={total}
          onSplitTypeChange={changeSplitType}
          onParticipantChange={updateParticipant}
        />

        {formError !== null && (
          <p role="alert" className="text-destructive text-sm">
            {formError}
          </p>
        )}
      </div>

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={pending || ctx === null}>
          {pending ? 'Saving…' : isEdit ? 'Save changes' : 'Add expense'}
        </Button>
      </DialogFooter>
    </form>
  );
}
