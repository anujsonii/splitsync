import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from '../helpers/database';
import { SyncEngine } from '@/sync/engine';
import { MemoryTransport, SyncTransportError } from '@/sync/transport';
import { createGroup, updateGroup } from '@/db/repositories/groups';
import { addMember } from '@/db/repositories/members';
import { createExpense } from '@/db/repositories/expenses';
import { getGroup, listExpenses, listMembers, listSplitsForGroup } from '@/db/queries';
import { computeSplits } from '@/features/expenses/splits';
import { signedPaise, type Paise } from '@/lib/money';
import type { GroupRow } from '@/db/types';

/**
 * End-to-end sync tests.
 *
 * Every test here runs two *real* engines, over two real Dexie databases, on
 * one shared in-memory server. That is the only arrangement that can catch the
 * failures that matter — a change that never leaves the outbox, an echo loop,
 * two phones that end up disagreeing — because each of those lives in the
 * interaction between the pieces rather than in any one of them.
 *
 * Timers are not faked. Each test drives `syncNow()` explicitly, so the
 * assertions are about what syncing *does*, not about when a timer fires.
 */

const p = (value: number): Paise => signedPaise(value);

let alpha: TestHarness;
let beta: TestHarness;
let server: MemoryTransport;

/**
 * Engines created by a test, so they can all be stopped before the databases
 * close. A failed run schedules a retry, and a retry that fires after its
 * Dexie instance is gone throws from a timer where no test can catch it.
 */
const engines: SyncEngine[] = [];

function makeEngine(options: ConstructorParameters<typeof SyncEngine>[0]): SyncEngine {
  const engine = new SyncEngine(options);
  engines.push(engine);
  return engine;
}

/** An engine with the background triggers off, driven by hand. */
function engineFor(harness: TestHarness, transport: MemoryTransport | null): SyncEngine {
  return makeEngine({
    ctx: harness.ctx,
    transport,
    isOnline: () => true,
    now: harness.ctx.now,
    random: () => 0,
  });
}

beforeEach(async () => {
  server = new MemoryTransport();
  alpha = await createTestHarness({ userId: 'user-alpha', deviceId: 'aaaaaaaa' });
  beta = await createTestHarness({ userId: 'user-beta', deviceId: 'bbbbbbbb' });
});

afterEach(async () => {
  for (const engine of engines) {
    engine.stop();
  }
  engines.length = 0;
  await alpha.close();
  await beta.close();
});

describe('push', () => {
  it('drains the outbox and leaves it empty once the server confirms', async () => {
    const engine = engineFor(alpha, server);
    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });

    expect(await alpha.db.outbox.count()).toBe(2); // group + creator membership
    await engine.syncNow();

    expect(await alpha.db.outbox.count()).toBe(0);
    expect(server.operations()).toHaveLength(2);
    expect(engine.getStatus()).toMatchObject({ phase: 'synced', pending: 0, error: null });
  });

  it('keeps every change in the outbox when the push fails', async () => {
    const engine = engineFor(alpha, server);
    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });

    server.failNextPush = new SyncTransportError('network down');
    await engine.syncNow();

    // Nothing may be dropped on a failure: the whole point of the outbox is
    // that a change survives until the server has it.
    expect(await alpha.db.outbox.count()).toBe(2);
    expect(server.operations()).toHaveLength(0);
    expect(engine.getStatus()).toMatchObject({ phase: 'error', pending: 2 });
    expect(engine.getStatus().error).toContain('network down');
  });

  it('records the failure on the queued entries so backoff can grow', async () => {
    const engine = engineFor(alpha, server);
    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });

    server.failNextPush = new SyncTransportError('network down');
    await engine.syncNow();

    const entries = await alpha.db.outbox.toArray();
    expect(entries.every((entry) => entry.attempts === 1)).toBe(true);
    expect(entries[0]?.last_error).toBe('network down');
  });

  it('recovers on the next run after a transient failure', async () => {
    const engine = engineFor(alpha, server);
    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });

    server.failNextPush = new SyncTransportError('network down');
    await engine.syncNow();

    await engine.syncNow();

    expect(await alpha.db.outbox.count()).toBe(0);
    expect(engine.getStatus()).toMatchObject({ phase: 'synced', error: null });
  });

  it('is idempotent when the same operations are pushed twice', async () => {
    const engine = engineFor(alpha, server);
    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    const queued = await alpha.db.outbox.toArray();

    await engine.syncNow();
    // Simulate a lost acknowledgement: the client never learned the first
    // push landed, so it sends the identical operations again.
    await server.push(queued);

    expect(server.operations()).toHaveLength(2);
  });

  it('queues changes while offline and sends them all on reconnect', async () => {
    let online = false;
    const engine = makeEngine({
      ctx: alpha.ctx,
      transport: server,
      isOnline: () => online,
      now: alpha.ctx.now,
      random: () => 0,
    });

    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    alpha.advance(1_000);
    await addMember(alpha.ctx, group.id, { kind: 'guest', name: 'Ravi' });

    await engine.syncNow();
    expect(engine.getStatus()).toMatchObject({ phase: 'offline', pending: 3 });
    expect(server.operations()).toHaveLength(0);

    online = true;
    await engine.syncNow();

    expect(engine.getStatus()).toMatchObject({ phase: 'synced', pending: 0 });
    expect(server.operations()).toHaveLength(3);
  });
});

describe('pull', () => {
  it('reproduces a whole group on a second device', async () => {
    const engineA = engineFor(alpha, server);
    const engineB = engineFor(beta, server);

    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    alpha.advance(1_000);
    const ravi = await addMember(alpha.ctx, group.id, { kind: 'guest', name: 'Ravi' });
    alpha.advance(1_000);
    const splits = computeSplits({
      total: p(90_000),
      splitType: 'equal',
      participants: [{ memberId: ravi.id, included: true, value: '' }],
    });
    await createExpense(alpha.ctx, group.id, {
      form: {
        description: 'Hotel',
        amount: '900',
        paid_by_member_id: ravi.id,
        split_type: 'equal',
        category: 'travel',
        date: '2026-12-13',
      },
      splits: splits.splits,
    });

    await engineA.syncNow();
    await engineB.syncNow();

    expect(await getGroup(group.id, beta.db)).toMatchObject({ name: 'Goa', emoji: '🏖️' });
    expect(await listMembers(group.id, beta.db)).toHaveLength(2);
    const expenses = await listExpenses(group.id, beta.db);
    expect(expenses).toHaveLength(1);
    expect(expenses[0]?.description).toBe('Hotel');
    expect(await listSplitsForGroup(group.id, beta.db)).toHaveLength(
      (await listSplitsForGroup(group.id, alpha.db)).length,
    );
  });

  it('does not push back what it just pulled', async () => {
    // The echo-loop test. If the pull path went through the local write path,
    // device B would queue an operation for every row it received and the two
    // devices would volley the same edit forever.
    const engineA = engineFor(alpha, server);
    const engineB = engineFor(beta, server);

    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    await engineA.syncNow();
    await engineB.syncNow();

    expect(await beta.db.outbox.count()).toBe(0);
    expect(server.operations()).toHaveLength(2);

    // And it stays settled however many times either device syncs.
    await engineB.syncNow();
    await engineA.syncNow();
    expect(server.operations()).toHaveLength(2);
  });

  it('advances the cursor so a second pull does no work', async () => {
    const engineA = engineFor(alpha, server);
    const engineB = engineFor(beta, server);

    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    await engineA.syncNow();
    await engineB.syncNow();

    const pullsAfterCatchUp = server.pullCalls;
    await engineB.syncNow();

    // One pull, which comes back empty — not a re-read of the whole log.
    expect(server.pullCalls).toBe(pullsAfterCatchUp + 1);
    expect(await beta.db.outbox.count()).toBe(0);
  });

  it('walks several pages when the log is longer than one page', async () => {
    const engineA = engineFor(alpha, server);
    const engineB = makeEngine({
      ctx: beta.ctx,
      transport: server,
      isOnline: () => true,
      now: beta.ctx.now,
      random: () => 0,
      pullPageSize: 2,
    });

    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    for (const name of ['Ravi', 'Asha', 'Dev', 'Kiran']) {
      alpha.advance(1_000);
      await addMember(alpha.ctx, group.id, { kind: 'guest', name });
    }
    await engineA.syncNow();
    await engineB.syncNow();

    expect(await listMembers(group.id, beta.db)).toHaveLength(5);
  });
});

describe('convergence between two devices', () => {
  /** Both devices sync until neither has anything left to say. */
  async function settle(a: SyncEngine, b: SyncEngine): Promise<void> {
    for (let round = 0; round < 4; round += 1) {
      await a.syncNow();
      await b.syncNow();
    }
  }

  async function groupsOf(harness: TestHarness, id: string): Promise<GroupRow | undefined> {
    return getGroup(id, harness.db);
  }

  it('keeps both edits when the two devices change different fields offline', async () => {
    const engineA = engineFor(alpha, server);
    const engineB = engineFor(beta, server);

    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    await settle(engineA, engineB);

    // Both go offline and edit different fields of the same row.
    alpha.advance(5_000);
    await updateGroup(alpha.ctx, group.id, { name: 'Goa 2027' });
    beta.advance(9_000);
    await updateGroup(beta.ctx, group.id, { emoji: '⛱️' });

    await settle(engineA, engineB);

    const onAlpha = await groupsOf(alpha, group.id);
    const onBeta = await groupsOf(beta, group.id);
    expect(onAlpha).toMatchObject({ name: 'Goa 2027', emoji: '⛱️' });
    expect(onBeta).toEqual(onAlpha);
  });

  it('resolves a true conflict on one field the same way on both devices', async () => {
    const engineA = engineFor(alpha, server);
    const engineB = engineFor(beta, server);

    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    await settle(engineA, engineB);

    alpha.advance(5_000);
    await updateGroup(alpha.ctx, group.id, { name: 'Alpha wins?' });
    beta.advance(9_000); // later wall clock, so beta's write is newer
    await updateGroup(beta.ctx, group.id, { name: 'Beta wins' });

    await settle(engineA, engineB);

    const onAlpha = await groupsOf(alpha, group.id);
    expect(onAlpha?.name).toBe('Beta wins');
    expect(await groupsOf(beta, group.id)).toEqual(onAlpha);
  });

  it('converges whichever device syncs first', async () => {
    const engineA = engineFor(alpha, server);
    const engineB = engineFor(beta, server);

    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    await settle(engineA, engineB);

    alpha.advance(5_000);
    await updateGroup(alpha.ctx, group.id, { name: 'From alpha' });
    beta.advance(9_000);
    await updateGroup(beta.ctx, group.id, { name: 'From beta', emoji: '⛱️' });

    // Beta pushes first this time, which is the reverse of the previous test.
    await engineB.syncNow();
    await engineA.syncNow();
    await engineB.syncNow();
    await engineA.syncNow();

    const onAlpha = await groupsOf(alpha, group.id);
    expect(onAlpha).toMatchObject({ name: 'From beta', emoji: '⛱️' });
    expect(await groupsOf(beta, group.id)).toEqual(onAlpha);
  });

  it('a device offline for a long time catches up without losing its own work', async () => {
    const engineA = engineFor(alpha, server);
    let betaOnline = true;
    const engineB = makeEngine({
      ctx: beta.ctx,
      transport: server,
      isOnline: () => betaOnline,
      now: beta.ctx.now,
      random: () => 0,
    });

    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    await settle(engineA, engineB);

    betaOnline = false;
    // Beta records an expense on the plane.
    beta.advance(1_000);
    const members = await listMembers(group.id, beta.db);
    const payer = members[0];
    expect(payer).toBeDefined();
    const split = computeSplits({
      total: p(45_000),
      splitType: 'equal',
      participants: [{ memberId: payer?.id ?? '', included: true, value: '' }],
    });
    await createExpense(beta.ctx, group.id, {
      form: {
        description: 'Taxi',
        amount: '450',
        paid_by_member_id: payer?.id ?? '',
        split_type: 'equal',
        category: 'travel',
        date: '2026-12-13',
      },
      splits: split.splits,
    });

    // Meanwhile alpha renames the group several times.
    for (const name of ['Goa trip', 'Goa 2027', 'Goa, finally']) {
      alpha.advance(2_000);
      await updateGroup(alpha.ctx, group.id, { name });
    }
    await engineA.syncNow();

    betaOnline = true;
    await settle(engineA, engineB);

    // Beta's expense reached alpha, and alpha's renames reached beta.
    expect(await listExpenses(group.id, alpha.db)).toHaveLength(1);
    expect((await groupsOf(beta, group.id))?.name).toBe('Goa, finally');
    expect(await groupsOf(beta, group.id)).toEqual(await groupsOf(alpha, group.id));
    expect(await beta.db.outbox.count()).toBe(0);
  });

  it('ends with byte-identical rows on both devices', async () => {
    const engineA = engineFor(alpha, server);
    const engineB = engineFor(beta, server);

    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    alpha.advance(1_000);
    await addMember(alpha.ctx, group.id, { kind: 'guest', name: 'Ravi' });
    await settle(engineA, engineB);

    alpha.advance(3_000);
    await updateGroup(alpha.ctx, group.id, { name: 'Goa 2027' });
    beta.advance(7_000);
    await addMember(beta.ctx, group.id, { kind: 'guest', name: 'Asha' });
    await settle(engineA, engineB);

    // Not just equal field values — identical rows, versions included. If the
    // field clocks differed, the next edit could resolve differently on each
    // device and they would drift apart later.
    for (const table of ['groups', 'group_members', 'expenses'] as const) {
      const fromAlpha = await alpha.db.table(table).orderBy('id').toArray();
      const fromBeta = await beta.db.table(table).orderBy('id').toArray();
      expect(fromBeta).toEqual(fromAlpha);
    }
  });
});

describe('status reporting', () => {
  it('reports disabled and never touches the network without a transport', async () => {
    const engine = engineFor(alpha, null);
    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });

    await engine.syncNow();

    expect(engine.getStatus()).toMatchObject({ phase: 'disabled', pending: 2 });
    expect(server.pushCalls).toBe(0);
  });

  it('notifies subscribers as the phase changes', async () => {
    const engine = engineFor(alpha, server);
    const phases: string[] = [];
    const unsubscribe = engine.subscribe((status) => phases.push(status.phase));

    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    await engine.syncNow();
    unsubscribe();

    expect(phases).toContain('syncing');
    expect(phases.at(-1)).toBe('synced');
  });

  it('collapses concurrent calls into a single run', async () => {
    const engine = engineFor(alpha, server);
    await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });

    await Promise.all([engine.syncNow(), engine.syncNow(), engine.syncNow()]);

    // One drain of the outbox, plus the one re-run that the overlapping calls
    // request — not three concurrent pushes racing to send the same rows.
    expect(server.operations()).toHaveLength(2);
    expect(await alpha.db.outbox.count()).toBe(0);
  });

  it('counts pending changes for the badge', async () => {
    const engine = engineFor(alpha, server);
    const { group } = await createGroup(alpha.ctx, { name: 'Goa', emoji: '🏖️' });
    alpha.advance(1_000);
    await addMember(alpha.ctx, group.id, { kind: 'guest', name: 'Ravi' });

    expect(await engine.refreshPending()).toBe(3);
    expect(engine.getStatus().pending).toBe(3);

    await engine.syncNow();
    expect(engine.getStatus().pending).toBe(0);
  });
});
