import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/db';
import {
  getGroup,
  listExpenses,
  listGroupSummaries,
  listMembers,
  listSplitsForGroup,
  memberNameMap,
  type GroupSummary,
} from '@/db/queries';
import type { ExpenseRow, ExpenseSplitRow, GroupMemberRow, GroupRow } from '@/db/types';

/**
 * Live data hooks.
 *
 * `useLiveQuery` re-runs its query whenever a table it read is written to, so
 * these hooks need no invalidation, no refetching and no store. A write in one
 * screen updates every other screen showing that data, including after a
 * background sync writes rows the user did not touch.
 *
 * `undefined` means "still loading"; an empty array means "loaded, nothing
 * there". Screens must distinguish the two or an empty state flashes on
 * every load.
 */

export function useGroupSummaries(): GroupSummary[] | undefined {
  return useLiveQuery(() => listGroupSummaries(db), []);
}

export function useGroup(groupId: string): GroupRow | undefined | null {
  // null = looked up and genuinely absent (deleted or a bad link).
  return useLiveQuery(async () => (await getGroup(groupId, db)) ?? null, [groupId]);
}

export function useMembers(groupId: string): GroupMemberRow[] | undefined {
  return useLiveQuery(() => listMembers(groupId, db), [groupId]);
}

export function useExpenses(groupId: string): ExpenseRow[] | undefined {
  return useLiveQuery(() => listExpenses(groupId, db), [groupId]);
}

export function useGroupSplits(groupId: string): ExpenseSplitRow[] | undefined {
  return useLiveQuery(() => listSplitsForGroup(groupId, db), [groupId]);
}

export function useMemberNames(groupId: string): ReadonlyMap<string, string> | undefined {
  return useLiveQuery(() => memberNameMap(groupId, db), [groupId]);
}
