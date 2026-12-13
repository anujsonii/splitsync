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
