import type { SettlementMethod, SettlementRow } from '@/db/types';
import { newId } from '@/lib/ids';
import { type Paise } from '@/lib/money';
import { applyWrites, rowWrite, type WriteContext } from '@/db/write';

/**
 * Settlement repository.
 *
 * A settlement records that money actually moved between two people. It is
 * always user-asserted: UPI gives us no callback and no payment status, so
 * nothing here is verified — the row means "someone pressed Mark as paid",
 * and the UI says exactly that rather than implying a confirmed transfer.
 */

export class SettlementValidationError extends Error {
  override readonly name = 'SettlementValidationError';
}

export interface RecordSettlementInput {
  readonly from_member_id: string;
  readonly to_member_id: string;
  readonly amount_paise: Paise;
  readonly method: SettlementMethod;
  readonly note?: string | null;
}

export async function recordSettlement(
  ctx: WriteContext,
  groupId: string,
  input: RecordSettlementInput,
): Promise<SettlementRow> {
  if (input.from_member_id === input.to_member_id) {
    throw new SettlementValidationError('A person cannot settle up with themselves');
  }
  if (input.amount_paise <= 0) {
    throw new SettlementValidationError('Enter an amount greater than ₹0');
  }

  // Both sides must be live members of *this* group, or the balances would
  // stop summing to zero.
  const [from, to] = await Promise.all([
    ctx.db.group_members.get(input.from_member_id),
    ctx.db.group_members.get(input.to_member_id),
  ]);
  for (const member of [from, to]) {
    if (member === undefined || member.deleted === 1 || member.group_id !== groupId) {
      throw new SettlementValidationError('Both people must be members of this group');
    }
  }

  const now = ctx.now().toISOString();
  const settlement: SettlementRow = {
    id: newId(),
    group_id: groupId,
    from_member_id: input.from_member_id,
    to_member_id: input.to_member_id,
    amount_paise: input.amount_paise,
    method: input.method,
    note: input.note ?? null,
    created_at: now,
    created_by: ctx.userId,
    hlc: '',
    updated_by: ctx.userId,
    updated_at: now,
    deleted: 0,
  };

  const { hlc: _hlc, ...fields } = settlement;
  await applyWrites(ctx, [rowWrite('settlements', settlement.id, groupId, fields)]);
  return settlement;
}

/**
 * Undo a settlement.
 *
 * Soft-deleted like everything else: the debt simply reappears in the
 * balances, which is the correct behaviour when someone marked a payment by
 * mistake.
 */
export async function deleteSettlement(ctx: WriteContext, settlementId: string): Promise<void> {
  const settlement = await ctx.db.settlements.get(settlementId);
  if (settlement === undefined) {
    return;
  }
  await applyWrites(ctx, [
    rowWrite('settlements', settlementId, settlement.group_id, { deleted: 1 }),
  ]);
}
