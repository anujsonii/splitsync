import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { formatPaise, type Paise } from '@/lib/money';
import type { SplitType } from '@/db/types';
import type { SplitComputation, SplitParticipant } from '@/features/expenses/splits';

/**
 * The split editor.
 *
 * Validation is live and *informative*: rather than only marking the form
 * invalid, it shows the running difference ("₹120.00 left to assign"), because
 * that is the number the user is actually trying to drive to zero.
 */

const SPLIT_TABS: readonly { readonly value: SplitType; readonly label: string }[] = [
  { value: 'equal', label: 'Equally' },
  { value: 'exact', label: 'Exact' },
  { value: 'percent', label: '%' },
  { value: 'shares', label: 'Shares' },
];

const UNIT_HINT: Partial<Record<SplitType, string>> = {
  exact: '₹',
  percent: '%',
  shares: '×',
};

export interface SplitEditorProps {
  readonly splitType: SplitType;
  readonly participants: readonly SplitParticipant[];
  readonly names: ReadonlyMap<string, string>;
  readonly computation: SplitComputation;
  readonly total: Paise;
  readonly onSplitTypeChange: (next: SplitType) => void;
  readonly onParticipantChange: (memberId: string, patch: Partial<SplitParticipant>) => void;
}

export function SplitEditor({
  splitType,
  participants,
  names,
  computation,
  onSplitTypeChange,
  onParticipantChange,
}: SplitEditorProps) {
  const amountByMember = new Map(
    computation.splits.map((split) => [split.member_id, split.amount_paise]),
  );
  const showsValueInput = splitType !== 'equal' && splitType !== 'itemized';

  return (
    <div className="flex flex-col gap-3">
      <Label asChild>
        <p className="text-sm font-medium">Split</p>
      </Label>

      <Tabs
        value={splitType === 'itemized' ? 'exact' : splitType}
        onValueChange={(value) => {
          onSplitTypeChange(value as SplitType);
        }}
      >
        <TabsList className="w-full">
          {SPLIT_TABS.map((tab) => (
            <TabsTrigger key={tab.value} value={tab.value} className="flex-1">
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <ul className="divide-border border-border flex flex-col divide-y rounded-xl border">
        {participants.map((participant) => {
          const name = names.get(participant.memberId) ?? 'Member';
          const share = amountByMember.get(participant.memberId);
          const inputId = `split-${participant.memberId}`;

          return (
            <li key={participant.memberId} className="flex items-center gap-3 p-3">
              <input
                type="checkbox"
                id={`include-${participant.memberId}`}
                checked={participant.included}
                onChange={(event) => {
                  onParticipantChange(participant.memberId, { included: event.target.checked });
                }}
                className="size-4 shrink-0 accent-[var(--primary)]"
              />
              <label
                htmlFor={`include-${participant.memberId}`}
                className={cn(
                  'min-w-0 flex-1 truncate text-sm',
                  !participant.included && 'text-muted-foreground line-through',
                )}
              >
                {name}
              </label>

              {showsValueInput && participant.included && (
                <span className="flex items-center gap-1">
                  <span aria-hidden="true" className="text-muted-foreground text-sm">
                    {UNIT_HINT[splitType]}
                  </span>
                  <Input
                    id={inputId}
                    value={participant.value}
                    inputMode="decimal"
                    aria-label={`${name}'s share`}
                    className="h-9 w-24 text-right"
                    onChange={(event) => {
                      onParticipantChange(participant.memberId, { value: event.target.value });
                    }}
                  />
                </span>
              )}

              <span
                className={cn(
                  'amount w-24 shrink-0 text-right text-sm tabular-nums',
                  participant.included ? 'text-foreground' : 'text-muted-foreground',
                )}
              >
                {participant.included && share !== undefined ? formatPaise(share) : '—'}
              </span>
            </li>
          );
        })}
      </ul>

      <p
        role="status"
        aria-live="polite"
        className={cn('text-sm', computation.valid ? 'text-muted-foreground' : 'text-destructive')}
      >
        {computation.valid
          ? 'The shares add up exactly.'
          : (computation.error ?? 'Check the shares above')}
        {!computation.valid && computation.remaining !== 0 && (
          <> {formatPaise(computation.remaining, { signed: true })} to go.</>
        )}
      </p>
    </div>
  );
}
