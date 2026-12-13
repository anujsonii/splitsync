import type { UserRow } from '@/db/types';
import { profileSchema, type ProfileInput } from '@/lib/schemas';
import { applyWrites, rowWrite, type WriteContext } from '@/db/write';

/**
 * The signed-in person's own profile.
 *
 * The UPI ID lives here rather than on the group member, because it belongs to
 * the person, not to one group — add it once and every group can pay you.
 * Guests have no profile and therefore no UPI ID, which is why the settle-up
 * dialog has to handle a payee with nothing to pay to.
 */
export async function updateProfile(
  ctx: WriteContext,
  input: ProfileInput,
): Promise<Partial<UserRow>> {
  const parsed = profileSchema.parse(input);

  const changes: Partial<UserRow> = {
    name: parsed.name,
    // Empty string means "cleared", which is stored as null so the column has
    // one representation of absence rather than two.
    email: parsed.email === undefined || parsed.email === '' ? null : parsed.email,
    upi_id: parsed.upi_id === undefined || parsed.upi_id === '' ? null : parsed.upi_id,
  };

  await applyWrites(ctx, [rowWrite('users', ctx.userId, null, changes)]);
  return changes;
}

/**
 * Link this device's local user row to a signed-in Supabase account.
 *
 * Called whenever a session appears. It deliberately *keeps* the existing
 * local user id: group memberships, expenses and settlements created before
 * sign-in already reference it, and rewriting that id would orphan every one
 * of them. The account is attached alongside, not swapped in.
 *
 * Idempotent — signing in again on the same device changes nothing, so it can
 * run on every auth state change without guarding the call site.
 */
export async function linkAuthAccount(
  ctx: WriteContext,
  account: { readonly authUserId: string; readonly email: string | null },
): Promise<void> {
  const existing = await ctx.db.users.get(ctx.userId);
  if (existing === undefined) {
    return;
  }

  const changes: Partial<UserRow> = {
    auth_user_id: account.authUserId,
    // Only fill the email in if the person has not set one themselves.
    ...(existing.email === null && account.email !== null ? { email: account.email } : {}),
  };

  await applyWrites(ctx, [rowWrite('users', ctx.userId, null, changes)]);
}
