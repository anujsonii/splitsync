import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, MoreVertical, Plus, ScanLine } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { routes } from '@/app/routes';
import { formatPaise, sumPaise, ZERO_PAISE } from '@/lib/money';
import type { ExpenseRow } from '@/db/types';
import { deleteGroup } from '@/db/repositories/groups';
import { deleteExpense } from '@/db/repositories/expenses';
import { useWriteContext } from '@/hooks/useWriteContext';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { useExpenses, useGroup, useMemberNames, useMembers } from '@/features/groups/useGroups';
import { MembersPanel } from '@/features/groups/MembersPanel';
import { ExpenseList } from '@/features/expenses/ExpenseList';
import { ExpenseDialog } from '@/features/expenses/ExpenseDialog';
import { ReceiptScanner } from '@/features/receipts/ReceiptScanner';
import { ExportButton } from '@/features/export/ExportButton';
import { BalancesPanel } from '@/features/settle/BalancesPanel';
import { useGroupLedger } from '@/features/settle/useBalances';

/** One group: its expenses, its people, and the actions on both. */
export function GroupDetailPage() {
  const { groupId = '' } = useParams<{ groupId: string }>();
  const navigate = useNavigate();
  const ctx = useWriteContext();
  const { run } = useAsyncAction();

  const group = useGroup(groupId);
  const members = useMembers(groupId);
  const expenses = useExpenses(groupId);
  const names = useMemberNames(groupId);
  const ledger = useGroupLedger(groupId, ctx?.userId ?? null);

  const [editing, setEditing] = useState<ExpenseRow | undefined>(undefined);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [deletingExpense, setDeletingExpense] = useState<ExpenseRow | null>(null);
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState(false);

  if (
    group === undefined ||
    members === undefined ||
    expenses === undefined ||
    names === undefined ||
    ledger === undefined
  ) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-9 w-48" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  if (group === null) {
    return (
      <div className="flex flex-col items-center gap-4 py-20 text-center">
        <h1 className="text-xl font-semibold">Group not found</h1>
        <p className="text-muted-foreground text-sm">It may have been deleted.</p>
        <Button asChild>
          <Link to={routes.groups}>Back to groups</Link>
        </Button>
      </div>
    );
  }

  const total = expenses.length === 0 ? ZERO_PAISE : sumPaise(expenses.map((e) => e.amount_paise));
  const memberIds = members.map((member) => member.id);
  const canAddExpense = memberIds.length > 0;

  return (
    <section className="flex flex-col gap-5">
      <div className="flex items-start gap-2">
        <Button asChild variant="ghost" size="icon" aria-label="Back to groups">
          <Link to={routes.groups}>
            <ArrowLeft aria-hidden="true" className="size-4" />
          </Link>
        </Button>

        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <span aria-hidden="true">{group.emoji}</span>
            <span className="truncate">{group.name}</span>
          </h1>
          <p className="text-muted-foreground text-sm">
            {members.length === 1 ? '1 member' : `${String(members.length)} members`} ·{' '}
            <span className="amount">{formatPaise(total, { compact: true })}</span> total
          </p>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Group actions">
              <MoreVertical aria-hidden="true" className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => {
                setConfirmDeleteGroup(true);
              }}
            >
              Delete group
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Tabs defaultValue="expenses">
        <TabsList className="w-full">
          <TabsTrigger value="expenses" className="flex-1">
            Expenses
          </TabsTrigger>
          <TabsTrigger value="balances" className="flex-1">
            Balances
          </TabsTrigger>
          <TabsTrigger value="members" className="flex-1">
            People
          </TabsTrigger>
        </TabsList>

        <TabsContent value="expenses" className="mt-4 flex flex-col gap-4">
          <div className="flex gap-2">
            <Button
              type="button"
              className="flex-1"
              disabled={!canAddExpense}
              onClick={() => {
                setEditing(undefined);
                setDialogOpen(true);
              }}
            >
              <Plus aria-hidden="true" className="size-4" />
              Add expense
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!canAddExpense}
              onClick={() => setScannerOpen(true)}
            >
              <ScanLine aria-hidden="true" className="size-4" />
              Scan receipt
            </Button>
          </div>
          <ExpenseList
            expenses={expenses}
            names={names}
            onEdit={(expense) => {
              setEditing(expense);
              setDialogOpen(true);
            }}
            onDelete={setDeletingExpense}
          />
          {expenses.length > 0 ? (
            <div className="flex justify-center pt-2">
              <ExportButton groupId={groupId} groupName={group.name} names={names} />
            </div>
          ) : null}
        </TabsContent>

        <TabsContent value="balances" className="mt-4">
          <BalancesPanel groupId={groupId} groupName={group.name} ledger={ledger} names={names} />
        </TabsContent>

        <TabsContent value="members" className="mt-4">
          <MembersPanel groupId={groupId} members={members} names={names} />
        </TabsContent>
      </Tabs>

      <ReceiptScanner
        groupId={groupId}
        memberIds={memberIds}
        names={names}
        open={scannerOpen}
        onOpenChange={setScannerOpen}
      />

      <ExpenseDialog
        groupId={groupId}
        memberIds={memberIds}
        names={names}
        expense={editing}
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setEditing(undefined);
          }
        }}
      />

      <AlertDialog
        open={deletingExpense !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingExpense(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this expense?</AlertDialogTitle>
            <AlertDialogDescription>
              “{deletingExpense?.description}” will be removed for everyone in the group.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = deletingExpense;
                setDeletingExpense(null);
                if (ctx !== null && target !== null) {
                  void run(() => deleteExpense(ctx, target.id), 'Expense deleted');
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmDeleteGroup} onOpenChange={setConfirmDeleteGroup}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{group.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Its expenses and balances go too. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmDeleteGroup(false);
                if (ctx !== null) {
                  void run(async () => {
                    await deleteGroup(ctx, groupId);
                    await navigate(routes.groups);
                  }, 'Group deleted');
                }
              }}
            >
              Delete group
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
