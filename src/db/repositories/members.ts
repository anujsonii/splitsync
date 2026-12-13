import type { Draft, GroupMemberRow } from '@/db/types';
import { newId } from '@/lib/ids';
import { addMemberSchema, type AddMemberInput } from '@/lib/schemas';
import { applyWrites, rowWrite, type WriteContext } from '@/db/write';

/**
 * Member repository.
 *
 * A member is a seat in a group, not a person with an account. Most people in
 * an Indian friend group will never install the app, so a member may be a
 * guest with nothing but a name. Expenses reference `group_members.id`, which
 * means a guest can later be claimed by a real account without touching a
 * single expense or split.
 */

/** Display name for a member, whoever they are. */
/**
 * Enough of a member to act on it: its own id and the group it belongs to.
 *
 * Narrower than `GroupMemberRow` on purpose, so these work equally on a row
 * read back from Dexie and on a draft just returned by `addMember`.
 */
export type MemberRef = Pick<GroupMemberRow, 'id' | 'group_id'>;

export function memberDisplayName(
  // Only the identifying fields, so this works on a freshly created draft as
  // well as on a stored row.
  member: Pick<GroupMemberRow, 'guest_name' | 'email'>,
  userName: string | undefined,
): string {
  if (member.guest_name !== null && member.guest_name !== '') {
    return member.guest_name;
  }
  if (userName !== undefined && userName !== '') {
    return userName;
  }
  return member.email ?? 'Member';
}

export async function addMember(
  ctx: WriteContext,
  groupId: string,
  input: AddMemberInput,
): Promise<Draft<GroupMemberRow>> {
  const parsed = addMemberSchema.parse(input);
  const now = ctx.now().toISOString();

  const member: Draft<GroupMemberRow> = {
    id: newId(),
    group_id: groupId,
    // An invited member has no account yet; `user_id` is filled in when they
    // accept, which is why expenses never point at `users.id` directly.
    user_id: null,
    guest_name: parsed.kind === 'guest' ? parsed.name : (parsed.name ?? null),
    email: parsed.kind === 'invite' ? parsed.email : null,
    joined_at: now,
    updated_by: ctx.userId,
    updated_at: now,
    deleted: 0,
  };

  await applyWrites(ctx, [rowWrite('group_members', member.id, groupId, member)]);
  return member;
}

export async function renameMember(
  ctx: WriteContext,
  member: MemberRef,
  name: string,
): Promise<void> {
  const trimmed = name.trim();
  if (trimmed === '') {
    throw new Error('Name is required');
  }
  await applyWrites(ctx, [
    rowWrite('group_members', member.id, member.group_id, { guest_name: trimmed }),
  ]);
}

/**
 * Whether a member can be removed.
 *
 * Someone who has paid for or shared in an expense cannot be removed, because
 * the balances reference them — removing them would make the group's debts
 * stop adding up. The UI explains this rather than silently refusing.
 */
export async function canRemoveMember(
  ctx: WriteContext,
  member: MemberRef,
): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
  const [paidCount, splitCount, settlementCount] = await Promise.all([
    ctx.db.expenses
      .where({ paid_by_member_id: member.id })
      .filter((e) => e.deleted === 0)
      .count(),
    ctx.db.expense_splits
      .where({ member_id: member.id })
      .filter((s) => s.deleted === 0)
      .count(),
    ctx.db.settlements
      .where({ group_id: member.group_id })
      .filter(
        (s) => s.deleted === 0 && (s.from_member_id === member.id || s.to_member_id === member.id),
      )
      .count(),
  ]);

  if (paidCount > 0 || splitCount > 0 || settlementCount > 0) {
    return {
      ok: false,
      reason: 'This person is part of existing expenses. Settle up first, or keep them here.',
    };
  }
  return { ok: true, reason: null };
}

export async function removeMember(ctx: WriteContext, member: MemberRef): Promise<void> {
  const { ok, reason } = await canRemoveMember(ctx, member);
  if (!ok) {
    throw new Error(reason ?? 'This member cannot be removed');
  }
  await applyWrites(ctx, [rowWrite('group_members', member.id, member.group_id, { deleted: 1 })]);
}
