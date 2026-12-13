import { useMemo, useState } from 'react';
import { Banknote, Info, Smartphone } from 'lucide-react';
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
import { Separator } from '@/components/ui/separator';
import { formatPaise, parseAmountToPaise, type Paise } from '@/lib/money';
import type { SettlementMethod } from '@/db/types';
import { recordSettlement } from '@/db/repositories/settlements';
import { useWriteContext } from '@/hooks/useWriteContext';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { buildUpiLink, canOpenUpiLinks, defaultSettlementNote } from '@/features/settle/upi';
import { UpiQrCode } from '@/features/settle/UpiQrCode';

/**
 * Settle up between two people.
 *
 * The honest bit: paying over UPI and *recording* the payment are two separate
 * steps, because they genuinely are two separate things. We hand the payment
 * off to a UPI app and never hear back, so the user tells us it happened. The
 * dialog states this outright rather than letting the flow imply the app
 * checked.
 */

export interface SettleUpDialogProps {
  readonly groupId: string;
  readonly groupName: string;
  readonly fromMemberId: string;
  readonly toMemberId: string;
  readonly fromName: string;
  readonly toName: string;
  /** The payee's UPI ID, when their account has one. */
  readonly payeeUpiId: string | null;
  readonly suggestedAmount: Paise;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function SettleUpDialog(props: SettleUpDialogProps) {
  const { open, onOpenChange } = props;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        {open && (
          <SettleUpForm
            {...props}
            key={`${props.fromMemberId}-${props.toMemberId}`}
            onClose={() => {
              onOpenChange(false);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SettleUpForm({
  groupId,
  groupName,
  fromMemberId,
  toMemberId,
  fromName,
  toName,
  payeeUpiId,
  suggestedAmount,
  onClose,
}: SettleUpDialogProps & { readonly onClose: () => void }) {
  const ctx = useWriteContext();
  const { pending, run } = useAsyncAction();

  const [amountText, setAmountText] = useState((suggestedAmount / 100).toFixed(2));
  const [method, setMethod] = useState<SettlementMethod>(payeeUpiId === null ? 'cash' : 'upi');
  const [error, setError] = useState<string | null>(null);

  const parsed = parseAmountToPaise(amountText);
  const amount: Paise | null = parsed.ok ? parsed.value : null;

  const upiLink = useMemo(() => {
    if (payeeUpiId === null || amount === null || amount <= 0) {
      return null;
    }
    try {
      return buildUpiLink({
        payeeUpiId,
        payeeName: toName,
        amount,
        note: defaultSettlementNote(groupName),
      });
    } catch {
      // A malformed stored VPA should not break the dialog — the user can
      // still record a cash settlement.
      return null;
    }
  }, [payeeUpiId, amount, toName, groupName]);

  const onMobile = canOpenUpiLinks();

  const save = async () => {
    if (ctx === null) {
      return;
    }
    if (amount === null || amount <= 0) {
      setError(parsed.ok ? 'Enter an amount greater than ₹0' : parsed.error);
      return;
    }
    setError(null);

    const ok = await run(
      () =>
        recordSettlement(ctx, groupId, {
          from_member_id: fromMemberId,
          to_member_id: toMemberId,
          amount_paise: amount,
          method,
          note: null,
        }),
      'Settlement recorded',
    );
    if (ok) {
      onClose();
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Settle up</DialogTitle>
        <DialogDescription>
          {fromName} pays {toName}.
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-4 py-4">
        <div className="flex flex-col gap-2">
          <Label htmlFor="settle-amount">Amount</Label>
          <Input
            id="settle-amount"
            value={amountText}
            inputMode="decimal"
            autoComplete="off"
            onChange={(event) => {
              setAmountText(event.target.value);
            }}
            aria-invalid={error !== null}
          />
          <p className="text-muted-foreground text-xs">Suggested: {formatPaise(suggestedAmount)}</p>
        </div>

        {payeeUpiId !== null && upiLink !== null && (
          <>
            <Separator />
            <div className="flex flex-col items-center gap-3">
              <p className="text-muted-foreground text-sm">
                Pay {toName} at <span className="text-foreground font-medium">{payeeUpiId}</span>
              </p>

              {onMobile ? (
                <Button asChild className="w-full" variant="secondary">
                  {/* A plain anchor: the OS resolves upi:// to the user's app. */}
                  <a href={upiLink}>
                    <Smartphone aria-hidden="true" className="size-4" />
                    Pay via UPI
                  </a>
                </Button>
              ) : (
                <>
                  <UpiQrCode link={upiLink} />
                  <p className="text-muted-foreground text-center text-xs">
                    Scan with any UPI app on your phone.
                  </p>
                </>
              )}
            </div>
          </>
        )}

        {payeeUpiId === null && (
          <p className="bg-secondary text-muted-foreground rounded-lg p-3 text-xs">
            {toName} has not added a UPI ID, so there is nothing to pay to. Record it as cash once
            you have settled another way.
          </p>
        )}

        <Separator />

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm font-medium">How was it paid?</legend>
          <div className="flex gap-2">
            {(['upi', 'cash'] as const).map((value) => (
              <Button
                key={value}
                type="button"
                variant={method === value ? 'default' : 'outline'}
                className="flex-1"
                aria-pressed={method === value}
                onClick={() => {
                  setMethod(value);
                }}
              >
                {value === 'upi' ? (
                  <Smartphone aria-hidden="true" className="size-4" />
                ) : (
                  <Banknote aria-hidden="true" className="size-4" />
                )}
                {value === 'upi' ? 'UPI' : 'Cash'}
              </Button>
            ))}
          </div>
        </fieldset>

        {/* Said plainly, because the app genuinely cannot know. */}
        <p className="border-border text-muted-foreground flex items-start gap-2 rounded-lg border p-3 text-xs">
          <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            SplitSync cannot check whether a payment went through — UPI gives apps no way to confirm
            it. Marking this as paid only records it here, for everyone in the group.
          </span>
        </p>

        {error !== null && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
      </div>

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" disabled={pending || ctx === null} onClick={() => void save()}>
          {pending ? 'Saving…' : 'Mark as paid'}
        </Button>
      </DialogFooter>
    </>
  );
}
