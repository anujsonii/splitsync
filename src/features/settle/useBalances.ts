import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/db';
import {
  listExpenses,
  listMembers,
  listSettlements,
  listSplitsForGroup,
  listUsers,
} from '@/db/queries';
import { computeBalances, type MemberBalance } from '@/features/settle/balances';
import { simplifyDebts, type Transfer } from '@/features/settle/simplify';

export interface GroupLedger {
  readonly balances: readonly MemberBalance[];
  readonly transfers: readonly Transfer[];
  /** Member id → UPI ID, for members linked to an account that has one. */
  readonly upiByMember: ReadonlyMap<string, string>;
  /** The member row representing the signed-in user in this group. */
  readonly myMemberId: string | null;
}

/**
 * The whole settle-up picture for a group, recomputed live.
 *
 * Balances are *derived*, never stored. Storing them would mean a second
 * source of truth to keep in step with every expense edit and every operation
 * arriving from sync — and a stale balance is worse than a slow one. Groups
 * are small, so recomputing from the rows is instant.
 */
export function useGroupLedger(
  groupId: string,
  currentUserId: string | null,
): GroupLedger | undefined {
  return useLiveQuery(async () => {
    const [members, expenses, splits, settlements, users] = await Promise.all([
      listMembers(groupId, db),
      listExpenses(groupId, db),
      listSplitsForGroup(groupId, db),
      listSettlements(groupId, db),
      listUsers(db),
    ]);

    const memberIds = members.map((member) => member.id);
    const balances = computeBalances({ memberIds, expenses, splits, settlements });
    const usersById = new Map(users.map((user) => [user.id, user]));

    const upiByMember = new Map<string, string>();
    for (const member of members) {
      const upi = member.user_id === null ? undefined : usersById.get(member.user_id)?.upi_id;
      if (upi !== null && upi !== undefined && upi !== '') {
        upiByMember.set(member.id, upi);
      }
    }

    const mine = members.find((member) => member.user_id === currentUserId);

    return {
      balances,
      transfers: simplifyDebts(balances),
      upiByMember,
      myMemberId: mine?.id ?? null,
    };
  }, [groupId, currentUserId]);
}
