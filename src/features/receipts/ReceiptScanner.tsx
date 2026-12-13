import { useCallback, useRef, useState } from 'react';
import { AlertTriangle, Camera, Check, Loader2, Plus, Trash2, Users } from 'lucide-react';
import { toast } from 'sonner';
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
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import { formatPaise, paise, parseAmountToPaise, type Paise } from '@/lib/money';
import { newId } from '@/lib/ids';
import { getWriteContext } from '@/db/session';
import { createExpense } from '@/db/repositories/expenses';
import { OcrError, recognizeReceipt, type OcrProgress } from '@/features/receipts/ocr';
import { receiptTotal, type ParsedReceipt } from '@/features/receipts/parse';
import {
  allocateItems,
  assignAllTo,
  extraOf,
  itemsTotal,
  memberShare,
  toggleAssignment,
  type AssignableItem,
} from '@/features/receipts/allocate';

/**
 * Scan a receipt and turn it into an itemised expense.
 *
 * The flow is three steps, and the shape of it follows from one decision:
 * **OCR output is a draft, never an answer.** A misread line that silently
 * becomes a charge is worse than no scanning at all, so every value the
 * recogniser produces is editable, the printed total is shown next to the
 * items so a mismatch is visible, and nothing is saved until the user has
 * assigned every item and pressed save.
 *
 *   choose a photo → check the items → say who had what
 */

type Step = 'choose' | 'review' | 'assign';

interface ReceiptScannerProps {
  readonly groupId: string;
  readonly memberIds: readonly string[];
  readonly names: ReadonlyMap<string, string>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** A row in the editable list. `amountText` is what the user sees and types. */
interface DraftItem {
  readonly id: string;
  readonly name: string;
  readonly amountText: string;
  readonly memberIds: readonly string[];
}

function toDrafts(receipt: ParsedReceipt): DraftItem[] {
  return receipt.items.map((item) => ({
    id: newId(),
    name: item.quantity > 1 ? `${String(item.quantity)} × ${item.name}` : item.name,
    amountText: (item.amount / 100).toFixed(2),
    memberIds: [],
  }));
}

/** Parse a draft row's amount, treating anything unreadable as zero. */
function amountOf(item: DraftItem): Paise {
  const parsed = parseAmountToPaise(item.amountText);
  return parsed.ok ? parsed.value : paise(0);
}

function toAssignable(items: readonly DraftItem[]): AssignableItem[] {
  return items.map((item) => ({
    id: item.id,
    name: item.name,
    amount: amountOf(item),
    memberIds: item.memberIds,
  }));
}

export function ReceiptScanner({
  groupId,
  memberIds,
  names,
  open,
  onOpenChange,
}: ReceiptScannerProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        {/* Keyed so closing and reopening starts a genuinely fresh scan rather
            than showing the last receipt's items. */}
        {open ? (
          <ScannerBody
            key="scan"
            groupId={groupId}
            memberIds={memberIds}
            names={names}
            onDone={() => {
              onOpenChange(false);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ScannerBody({
  groupId,
  memberIds,
  names,
  onDone,
}: {
  readonly groupId: string;
  readonly memberIds: readonly string[];
  readonly names: ReadonlyMap<string, string>;
  readonly onDone: () => void;
}) {
  const [step, setStep] = useState<Step>('choose');
  const [progress, setProgress] = useState<OcrProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<DraftItem[]>([]);
  const [totalText, setTotalText] = useState('');
  const [rawText, setRawText] = useState('');
  const [showRaw, setShowRaw] = useState(false);
  const [payer, setPayer] = useState<string>(memberIds[0] ?? '');
  const [saving, setSaving] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const scan = useCallback(async (file: File) => {
    setError(null);
    setProgress({ stage: 'preparing', progress: 0, label: 'Preparing the photo' });
    try {
      const result = await recognizeReceipt(file, { onProgress: setProgress });
      setItems(toDrafts(result.receipt));
      setTotalText((receiptTotal(result.receipt) / 100).toFixed(2));
      setRawText(result.text);
      setStep('review');
      if (result.receipt.items.length === 0) {
        setError(
          'No items could be read from that photo. Try a straighter, brighter shot — or add the lines by hand.',
        );
      }
    } catch (caught) {
      setError(
        caught instanceof OcrError ? caught.message : 'Something went wrong reading that photo',
      );
    } finally {
      setProgress(null);
    }
  }, []);

  const total = (() => {
    const parsed = parseAmountToPaise(totalText);
    return parsed.ok ? parsed.value : paise(0);
  })();

  const assignable = toAssignable(items);
  const allocation = allocateItems({ items: assignable, total, memberIds });
  const linesTotal = itemsTotal(assignable);
  const extra = extraOf(total, assignable);

  const save = async () => {
    if (!allocation.valid || payer === '') {
      return;
    }
    setSaving(true);
    try {
      const ctx = await getWriteContext();
      await createExpense(ctx, groupId, {
        form: {
          description: 'Receipt',
          amount: totalText,
          paid_by_member_id: payer,
          split_type: 'itemized',
          category: 'food',
          date: new Date().toISOString().slice(0, 10),
        },
        splits: allocation.splits,
      });
      toast.success('Receipt added', {
        description: `${formatPaise(total)} split across ${String(memberIds.length)} people`,
      });
      onDone();
    } catch (caught) {
      setSaving(false);
      toast.error('Could not save the receipt', {
        description: caught instanceof Error ? caught.message : undefined,
      });
    }
  };

  // -- step: choose a photo ------------------------------------------------

  if (step === 'choose') {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Scan a receipt</DialogTitle>
          <DialogDescription>
            Take a photo and SplitSync will read the items. You can fix anything it gets wrong
            before saving.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 py-2">
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            // `capture` opens the camera directly on a phone and is ignored on
            // a desktop, where it falls back to the file picker.
            capture="environment"
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file !== undefined) {
                void scan(file);
              }
            }}
          />

          {progress === null ? (
            <>
              <Button
                type="button"
                className="h-24 flex-col gap-2"
                onClick={() => fileInput.current?.click()}
              >
                <Camera aria-hidden="true" className="size-6" />
                Take or choose a photo
              </Button>
              <p className="text-muted-foreground text-xs leading-relaxed">
                The first scan downloads the text recogniser (about 10&nbsp;MB) and needs a
                connection. After that, scanning works with no internet at all.
              </p>
            </>
          ) : (
            <ProgressPanel progress={progress} />
          )}

          {error !== null ? <ErrorNote>{error}</ErrorNote> : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        </DialogFooter>
      </>
    );
  }

  // -- step: check the items -----------------------------------------------

  if (step === 'review') {
    const balanced = linesTotal === total;
    return (
      <>
        <DialogHeader>
          <DialogTitle>Check the items</DialogTitle>
          <DialogDescription>
            Fix anything that was misread, then say who had what.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3 py-2">
          <div className="grid gap-1.5">
            <Label htmlFor="receipt-total">Total charged</Label>
            <Input
              id="receipt-total"
              inputMode="decimal"
              value={totalText}
              onChange={(event) => setTotalText(event.target.value)}
              className="amount"
            />
            <p className="text-muted-foreground text-xs">
              Taken from the printed total, so tax and rounding are included.
            </p>
          </div>

          <Separator />

          <div className="flex flex-col gap-2">
            {items.map((item, index) => (
              <div key={item.id} className="flex items-center gap-2">
                <Input
                  aria-label={`Item ${String(index + 1)} name`}
                  value={item.name}
                  onChange={(event) => {
                    const { value } = event.target;
                    setItems((current) =>
                      current.map((row) => (row.id === item.id ? { ...row, name: value } : row)),
                    );
                  }}
                />
                <Input
                  aria-label={`Item ${String(index + 1)} amount`}
                  inputMode="decimal"
                  value={item.amountText}
                  className="amount w-24 shrink-0 text-right"
                  onChange={(event) => {
                    const { value } = event.target;
                    setItems((current) =>
                      current.map((row) =>
                        row.id === item.id ? { ...row, amountText: value } : row,
                      ),
                    );
                  }}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove ${item.name}`}
                  onClick={() => {
                    setItems((current) => current.filter((row) => row.id !== item.id));
                  }}
                >
                  <Trash2 aria-hidden="true" className="size-4" />
                </Button>
              </div>
            ))}

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setItems((current) => [
                  ...current,
                  { id: newId(), name: '', amountText: '', memberIds: [] },
                ]);
              }}
            >
              <Plus aria-hidden="true" className="size-4" />
              Add a line
            </Button>
          </div>

          <Separator />

          {/* The reconciliation line. Shown rather than hidden, because a gap
              means a line was missed or misread, and the user is the only one
              who can see the paper. */}
          <dl className="text-sm">
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Items</dt>
              <dd className="amount">{formatPaise(linesTotal)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Tax, service &amp; rounding</dt>
              <dd className="amount">{formatPaise(extra, { signed: true })}</dd>
            </div>
            <div className="flex justify-between font-medium">
              <dt>Total</dt>
              <dd className="amount">{formatPaise(total)}</dd>
            </div>
          </dl>

          {!balanced && extra !== 0 ? (
            <p className="text-muted-foreground text-xs leading-relaxed">
              The difference will be split in proportion to what each person ordered — which is how
              tax is actually charged.
            </p>
          ) : null}

          {error !== null ? <ErrorNote>{error}</ErrorNote> : null}

          <button
            type="button"
            className="text-muted-foreground hover:text-foreground self-start text-xs underline"
            onClick={() => setShowRaw((value) => !value)}
          >
            {showRaw ? 'Hide' : 'Show'} the text that was read
          </button>
          {showRaw ? (
            <pre className="bg-muted text-muted-foreground max-h-40 overflow-auto rounded-md p-2 text-[11px] whitespace-pre-wrap">
              {rawText === '' ? 'Nothing was recognised.' : rawText}
            </pre>
          ) : null}
        </div>

        <DialogFooter className="gap-2">
          <Button type="button" variant="ghost" onClick={() => setStep('choose')}>
            Back
          </Button>
          <Button
            type="button"
            disabled={items.length === 0 || total === 0}
            onClick={() => {
              // Everyone shares everything by default: for most group meals
              // that is already correct, and it means the common case needs no
              // tapping at all.
              setItems((current) =>
                assignAllTo(toAssignable(current), memberIds).map((item, index) => ({
                  id: item.id,
                  name: current[index]?.name ?? item.name,
                  amountText: current[index]?.amountText ?? '',
                  memberIds: item.memberIds,
                })),
              );
              setStep('assign');
            }}
          >
            Who had what?
          </Button>
        </DialogFooter>
      </>
    );
  }

  // -- step: assign items --------------------------------------------------

  return (
    <>
      <DialogHeader>
        <DialogTitle>Who had what?</DialogTitle>
        <DialogDescription>
          Tap a name to add or remove them from a line. Tax is shared in proportion.
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-4 py-2">
        <div className="grid gap-1.5">
          <Label htmlFor="receipt-payer">Paid by</Label>
          <select
            id="receipt-payer"
            value={payer}
            onChange={(event) => setPayer(event.target.value)}
            className="border-input bg-background focus-visible:ring-ring h-9 rounded-md border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none"
          >
            {memberIds.map((id) => (
              <option key={id} value={id}>
                {names.get(id) ?? 'Member'}
              </option>
            ))}
          </select>
        </div>

        <Separator />

        <ul className="flex flex-col gap-3">
          {items.map((item) => (
            <li key={item.id} className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-medium">{item.name || 'Unnamed line'}</span>
                <span className="amount text-sm">{formatPaise(amountOf(item))}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {memberIds.map((id) => {
                  const selected = item.memberIds.includes(id);
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setItems((current) => {
                          const next = toggleAssignment(toAssignable(current), item.id, id);
                          return current.map((row, index) => ({
                            ...row,
                            memberIds: next[index]?.memberIds ?? row.memberIds,
                          }));
                        });
                      }}
                      className={cn(
                        'focus-visible:ring-ring rounded-full border px-2.5 py-1 text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none',
                        selected
                          ? 'bg-primary text-primary-foreground border-transparent'
                          : 'border-border text-muted-foreground hover:bg-muted',
                      )}
                    >
                      {selected ? (
                        <Check aria-hidden="true" className="mr-1 inline size-3" />
                      ) : null}
                      {names.get(id) ?? 'Member'}
                    </button>
                  );
                })}
              </div>
              {item.memberIds.length === 0 ? (
                <span className="text-destructive text-xs">Nobody has claimed this line</span>
              ) : null}
            </li>
          ))}
        </ul>

        <Separator />

        <div className="flex flex-col gap-1.5">
          <span className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
            <Users aria-hidden="true" className="size-3.5" />
            Each person owes
          </span>
          {memberIds.map((id) => (
            <div key={id} className="flex justify-between text-sm">
              <span>{names.get(id) ?? 'Member'}</span>
              <span className="amount">
                {allocation.valid ? formatPaise(memberShare(allocation, id)) : '—'}
              </span>
            </div>
          ))}
          <div className="flex justify-between border-t pt-1.5 text-sm font-medium">
            <span>Total</span>
            <span className="amount">{formatPaise(total)}</span>
          </div>
        </div>

        {allocation.error !== null ? (
          <Badge variant="outline" className="text-destructive self-start">
            {allocation.error}
          </Badge>
        ) : null}
      </div>

      <DialogFooter className="gap-2">
        <Button type="button" variant="ghost" onClick={() => setStep('review')}>
          Back
        </Button>
        <Button type="button" disabled={!allocation.valid || saving} onClick={() => void save()}>
          {saving ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
          Save expense
        </Button>
      </DialogFooter>
    </>
  );
}

function ProgressPanel({ progress }: { readonly progress: OcrProgress }) {
  const percent = Math.round(progress.progress * 100);
  return (
    <div className="flex flex-col gap-2 py-4">
      <div className="flex items-center justify-between text-sm">
        <span className="flex items-center gap-2">
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          {progress.label}
        </span>
        <span className="amount text-muted-foreground">{percent}%</span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Reading the receipt"
        className="bg-muted h-2 overflow-hidden rounded-full"
      >
        <div
          className="bg-primary h-full rounded-full transition-[width] duration-300"
          style={{ width: `${String(percent)}%` }}
        />
      </div>
    </div>
  );
}

function ErrorNote({ children }: { readonly children: React.ReactNode }) {
  return (
    <p className="text-destructive flex items-start gap-2 text-xs leading-relaxed">
      <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      {children}
    </p>
  );
}
