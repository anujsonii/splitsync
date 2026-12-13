import type { Draft, GroupMemberRow, GroupRow } from '@/db/types';
import { newId, newInviteCode } from '@/lib/ids';
import { createGroupSchema, type CreateGroupInput } from '@/lib/schemas';
import { applyWrites, rowWrite, type WriteContext } from '@/db/write';

/**
 * Group repository.
 *
 * Repositories are the only place that writes. They validate with the same zod
 * schemas the forms use, then hand a batch of row changes to `applyWrites`,
 * which makes the change and queues its sync operation atomically.
 */

export interface CreateGroupResult {
  readonly group: Draft<GroupRow>;
  readonly creatorMember: Draft<GroupMemberRow>;
}

/**
 * Create a group, with its creator already a member.
 *
 * Both rows are written in one batch, therefore one transaction. A group whose
 * creator is not a member would be unusable — they could not be paid back —
 * and a half-created group is exactly what a crash between two separate writes
 * would leave behind.
 */
export async function createGroup(
  ctx: WriteContext,
  input: CreateGroupInput,
): Promise<CreateGroupResult> {
  const { name, emoji } = createGroupSchema.parse(input);
  const now = ctx.now().toISOString();

  const group: Draft<GroupRow> = {
    id: newId(),
    name,
    emoji,
    created_by: ctx.userId,
    created_at: now,
    invite_code: newInviteCode(),
    updated_by: ctx.userId,
    updated_at: now,
    deleted: 0,
  };

  const creatorMember: Draft<GroupMemberRow> = {
    id: newId(),
    group_id: group.id,
    user_id: ctx.userId,
    guest_name: null,
    email: null,
    joined_at: now,
    updated_by: ctx.userId,
    updated_at: now,
    deleted: 0,
  };

  // The drafts are written as-is: applyWrites owns the clock and stamps the
  // versions, which is why a draft has none to strip.
  await applyWrites(ctx, [
    rowWrite('groups', group.id, group.id, group),
    rowWrite('group_members', creatorMember.id, group.id, creatorMember),
  ]);

  return { group, creatorMember };
}

/** Rename a group and/or change its emoji. */
export async function updateGroup(
  ctx: WriteContext,
  groupId: string,
  changes: Partial<Pick<GroupRow, 'name' | 'emoji'>>,
): Promise<void> {
  const parsed = createGroupSchema.partial().parse(changes);
  // Row fields are readonly by design, so the patch is built immutably.
  const next: Partial<GroupRow> = {
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    ...(parsed.emoji !== undefined ? { emoji: parsed.emoji } : {}),
  };
  if (Object.keys(next).length === 0) {
    return;
  }
  await applyWrites(ctx, [rowWrite('groups', groupId, groupId, next)]);
}

/**
 * Soft-delete a group and everything in it.
 *
 * Tombstones, never row removal: a device that was offline when the group was
 * deleted has no way to learn about a row that simply vanished, and would push
 * it straight back on its next sync. Children are tombstoned explicitly rather
 * than relying on the parent, so a stale device cannot resurrect an expense
 * into a deleted group.
 */
export async function deleteGroup(ctx: WriteContext, groupId: string): Promise<void> {
  const [members, expenses, splits, settlements] = await Promise.all([
    ctx.db.group_members.where({ group_id: groupId }).toArray(),
    ctx.db.expenses.where({ group_id: groupId }).toArray(),
    ctx.db.expense_splits.where({ group_id: groupId }).toArray(),
    ctx.db.settlements.where({ group_id: groupId }).toArray(),
  ]);

  await applyWrites(ctx, [
    rowWrite('groups', groupId, groupId, { deleted: 1 }),
    ...members.map((row) => rowWrite('group_members', row.id, groupId, { deleted: 1 })),
    ...expenses.map((row) => rowWrite('expenses', row.id, groupId, { deleted: 1 })),
    ...splits.map((row) => rowWrite('expense_splits', row.id, groupId, { deleted: 1 })),
    ...settlements.map((row) => rowWrite('settlements', row.id, groupId, { deleted: 1 })),
  ]);
}

/**
 * Leave a group: tombstone your own membership but leave the group standing
 * for everyone else. Your past expenses stay — the others still owe what they
 * owe.
 */
export async function leaveGroup(ctx: WriteContext, groupId: string): Promise<void> {
  const membership = await ctx.db.group_members
    .where({ group_id: groupId, user_id: ctx.userId })
    .first();
  if (membership === undefined) {
    return;
  }
  await applyWrites(ctx, [rowWrite('group_members', membership.id, groupId, { deleted: 1 })]);
}
