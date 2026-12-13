import { describe, expect, it } from 'vitest';
import type { Operation } from '@/db/types';
import { applyOperation, applyOperations, groupByTable, type MergeableRow } from '@/sync/merge';
import { createHlcClock } from '@/sync/hlc';

/**
 * Two simulated devices with independent clocks, which is the only way to
 * generate genuinely concurrent operations deterministically.
 */
function device(nodeId: string, startTime: number) {
  let time = startTime;
  const clock = createHlcClock({ nodeId, now: () => time });
  return {
    nodeId,
    advance: (ms: number) => {
      time += ms;
    },
    /** Produce an operation as this device would. */
    edit: (rowId: string, changed: Record<string, unknown>): Operation => ({
      op_id: `${nodeId}-${String(time)}-${Math.random().toString(36).slice(2, 8)}`,
      table: 'expenses',
      row_id: rowId,
      changed_fields: changed,
      hlc: clock.tick(),
      device_id: nodeId,
      user_id: `user-${nodeId}`,
      group_id: 'g1',
      created_at: new Date(time).toISOString(),
    }),
  };
}

const rowsFrom = (...ops: Operation[]) => applyOperations(new Map(), ops);
const get = (map: ReadonlyMap<string, MergeableRow>, id: string) => map.get(id);

describe('applyOperation() — basics', () => {
  it('creates a row that has never been seen', () => {
    const a = device('aaa', 1000);
    const result = applyOperation(undefined, a.edit('e1', { description: 'Dinner' }));

    expect(result.outcome).toBe('created');
    expect(result.row).toMatchObject({ id: 'e1', description: 'Dinner' });
  });

  it('updates an existing row field by field', () => {
    const a = device('aaa', 1000);
    const created = applyOperation(
      undefined,
      a.edit('e1', { description: 'Dinner', amount_paise: 1000 }),
    );
    a.advance(10);
    const updated = applyOperation(created.row ?? undefined, a.edit('e1', { amount_paise: 2000 }));

    expect(updated.outcome).toBe('updated');
    // The untouched field survives — this is the point of field-level ops.
    expect(updated.row).toMatchObject({ description: 'Dinner', amount_paise: 2000 });
  });

  it('never lets an operation rewrite a row id or forge its version', () => {
    const a = device('aaa', 1000);
    const op = a.edit('e1', { id: 'hijacked', hlc: 'zzz', description: 'Dinner' });
    const result = applyOperation(undefined, op);

    expect(result.row?.id).toBe('e1');
    expect(result.row?.hlc).toBe(op.hlc);
  });
});

describe('scenario: concurrent edits from two devices', () => {
  it('resolves to the later HLC, and both devices agree', () => {
    const a = device('aaa', 1000);
    const b = device('bbb', 1000);

    const create = a.edit('e1', { description: 'Dinner', amount_paise: 90_000 });
    // Both edit the same field while offline. B's clock is 50ms later.
    a.advance(10);
    const editA = a.edit('e1', { amount_paise: 100_000 });
    b.advance(60);
    const editB = b.edit('e1', { amount_paise: 120_000 });

    // Device A's view: it applies its own edit, then receives B's.
    const viewA = rowsFrom(create, editA, editB);
    // Device B's view: it receives A's edit after making its own.
    const viewB = rowsFrom(create, editB, editA);

    expect(get(viewA, 'e1')?.amount_paise).toBe(120_000);
    expect(get(viewA, 'e1')).toEqual(get(viewB, 'e1'));
  });

  it('keeps both edits when they touch different fields', () => {
    const a = device('aaa', 1000);
    const b = device('bbb', 1000);

    const create = a.edit('e1', { description: 'Dinner', amount_paise: 90_000, category: 'food' });
    a.advance(10);
    const editA = a.edit('e1', { amount_paise: 100_000 });
    b.advance(60);
    const editB = b.edit('e1', { description: 'Dinner at Pind' });

    const merged = get(rowsFrom(create, editA, editB), 'e1');

    // Neither person loses their work, which row-level LWW could not manage.
    expect(merged).toMatchObject({
      amount_paise: 100_000,
      description: 'Dinner at Pind',
      category: 'food',
    });
  });

  it('breaks an exact tie by device id, identically on both sides', () => {
    // Same physical time, same counter: only the node id separates them.
    const a = device('aaa', 1000);
    const b = device('bbb', 1000);
    const editA = a.edit('e1', { amount_paise: 100 });
    const editB = b.edit('e1', { amount_paise: 200 });

    const viewA = rowsFrom(editA, editB);
    const viewB = rowsFrom(editB, editA);

    // 'bbb' > 'aaa', so B wins — on both devices.
    expect(get(viewA, 'e1')?.amount_paise).toBe(200);
    expect(get(viewB, 'e1')?.amount_paise).toBe(200);
  });
});

describe('scenario: delete versus edit', () => {
  it('a later delete beats an earlier edit', () => {
    const a = device('aaa', 1000);
    const b = device('bbb', 1000);

    const create = a.edit('e1', { description: 'Dinner', deleted: 0 });
    a.advance(10);
    const edit = a.edit('e1', { description: 'Dinner at Pind' });
    b.advance(80);
    const remove = b.edit('e1', { deleted: 1 });

    const merged = get(rowsFrom(create, edit, remove), 'e1');
    expect(merged?.deleted).toBe(1);
    // The edit is not lost, just invisible — undeleting restores the text.
    expect(merged?.description).toBe('Dinner at Pind');
  });

  it('a later edit resurrects a row deleted earlier', () => {
    const a = device('aaa', 1000);
    const b = device('bbb', 1000);

    const create = a.edit('e1', { description: 'Dinner', deleted: 0 });
    a.advance(10);
    const remove = a.edit('e1', { deleted: 1 });
    b.advance(80);
    const edit = b.edit('e1', { description: 'Dinner at Pind' });

    const merged = get(rowsFrom(create, remove, edit), 'e1');

    // The edit is newer but says nothing about `deleted`, so the tombstone
    // stands. Deliberate: editing a row you had not yet seen deleted must not
    // silently bring it back for everyone.
    expect(merged?.deleted).toBe(1);
    expect(merged?.description).toBe('Dinner at Pind');
  });

  it('converges whichever order the delete and edit arrive in', () => {
    const a = device('aaa', 1000);
    const b = device('bbb', 1000);
    const create = a.edit('e1', { description: 'Dinner', deleted: 0 });
    a.advance(10);
    const edit = a.edit('e1', { description: 'Renamed' });
    b.advance(80);
    const remove = b.edit('e1', { deleted: 1 });

    expect(get(rowsFrom(create, edit, remove), 'e1')).toEqual(
      get(rowsFrom(create, remove, edit), 'e1'),
    );
  });
});

describe('scenario: duplicate delivery', () => {
  it('applying the same operation twice changes nothing', () => {
    const a = device('aaa', 1000);
    const create = a.edit('e1', { description: 'Dinner', amount_paise: 1000 });

    const once = rowsFrom(create);
    const twice = rowsFrom(create, create);

    expect(get(twice, 'e1')).toEqual(get(once, 'e1'));
  });

  it('reports a duplicate distinctly from a stale operation', () => {
    const a = device('aaa', 1000);
    const create = a.edit('e1', { description: 'Dinner' });
    const row = applyOperation(undefined, create).row ?? undefined;

    expect(applyOperation(row, create).outcome).toBe('ignored-duplicate');
    expect(applyOperation(row, create).row).toBeNull();
  });

  it('survives an operation delivered ten times in a row', () => {
    const a = device('aaa', 1000);
    const create = a.edit('e1', { description: 'Dinner', amount_paise: 5000 });
    a.advance(10);
    const update = a.edit('e1', { amount_paise: 7000 });

    const repeated = Array.from({ length: 10 }, () => [create, update]).flat();
    expect(get(rowsFrom(...repeated), 'e1')).toEqual(get(rowsFrom(create, update), 'e1'));
  });
});

describe('scenario: out-of-order delivery', () => {
  it('an update arriving before its create still ends up correct', () => {
    const a = device('aaa', 1000);
    const create = a.edit('e1', { description: 'Dinner', amount_paise: 1000, category: 'food' });
    a.advance(10);
    const update = a.edit('e1', { amount_paise: 2000 });

    const inOrder = get(rowsFrom(create, update), 'e1');
    const reversed = get(rowsFrom(update, create), 'e1');

    // The late create backfills the fields the update never mentioned,
    // without overwriting the newer amount.
    expect(reversed).toMatchObject({ amount_paise: 2000, description: 'Dinner', category: 'food' });
    expect(reversed).toEqual(inOrder);
  });

  it('converges for every permutation of a four-operation history', () => {
    const a = device('aaa', 1000);
    const b = device('bbb', 1000);
    const ops = [
      a.edit('e1', { description: 'Dinner', amount_paise: 1000, deleted: 0 }),
      (a.advance(10), a.edit('e1', { amount_paise: 2000 })),
      (b.advance(30), b.edit('e1', { description: 'Dinner at Pind' })),
      (b.advance(10), b.edit('e1', { category: 'food' })),
    ];

    const permute = <T>(items: readonly T[]): T[][] =>
      items.length <= 1
        ? [[...items]]
        : items.flatMap((item, index) =>
            permute([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
              item,
              ...rest,
            ]),
          );

    const expected = get(rowsFrom(...ops), 'e1');
    const orders = permute(ops);
    expect(orders).toHaveLength(24);

    for (const order of orders) {
      // Every arrival order must produce byte-identical state.
      expect(get(rowsFrom(...order), 'e1')).toEqual(expected);
    }
  });

  it('converges across three devices and interleaved histories', () => {
    const a = device('aaa', 1000);
    const b = device('bbb', 1005);
    const c = device('ccc', 1010);

    const ops = [
      a.edit('e1', { description: 'Trip', amount_paise: 10_000, deleted: 0 }),
      (b.advance(5), b.edit('e1', { amount_paise: 20_000 })),
      (c.advance(5), c.edit('e1', { category: 'travel' })),
      (a.advance(20), a.edit('e1', { description: 'Trip to Goa' })),
      (b.advance(20), b.edit('e1', { deleted: 1 })),
    ];

    const forwards = get(rowsFrom(...ops), 'e1');
    const backwards = get(rowsFrom(...[...ops].reverse()), 'e1');
    const shuffled = get(rowsFrom(ops[2]!, ops[0]!, ops[4]!, ops[1]!, ops[3]!), 'e1');

    expect(backwards).toEqual(forwards);
    expect(shuffled).toEqual(forwards);
  });
});

describe('groupByTable()', () => {
  it('splits a mixed batch by target table', () => {
    const a = device('aaa', 1000);
    const expense = a.edit('e1', { description: 'Dinner' });
    const split = { ...a.edit('s1', { amount_paise: 500 }), table: 'expense_splits' as const };

    const grouped = groupByTable([expense, split]);
    expect(grouped.get('expenses')).toHaveLength(1);
    expect(grouped.get('expense_splits')).toHaveLength(1);
  });
});

describe('per-field versions', () => {
  it('records which operation last wrote each field', () => {
    const asha = device('aaa', 1_000);
    const create = asha.edit('e1', { description: 'Dinner', amount_paise: 1000 });
    asha.advance(50);
    const edit = asha.edit('e1', { amount_paise: 2000 });

    const row = get(rowsFrom(create, edit), 'e1');
    expect(row?.field_hlc).toEqual({
      description: create.hlc,
      amount_paise: edit.hlc,
    });
  });

  it('resolves each field against its own writer, not the row version', () => {
    // Ravi's edit is older than the row as a whole but newer than the
    // specific field it touches, so it must still win that field. A
    // row-level comparison would wrongly reject it as stale.
    const asha = device('aaa', 1_000);
    const ravi = device('bbb', 1_000);

    const create = asha.edit('e1', { description: 'Dinner', amount_paise: 1000 });
    ravi.advance(20);
    const describeIt = ravi.edit('e1', { description: 'Team dinner' });
    asha.advance(80);
    const reprice = asha.edit('e1', { amount_paise: 5000 });

    const row = get(rowsFrom(create, reprice, describeIt), 'e1');
    expect(row).toMatchObject({ description: 'Team dinner', amount_paise: 5000 });
    // The row version is the newest write to it, even though `description`
    // was last set by an older one.
    expect(row?.hlc).toBe(reprice.hlc);
  });

  it('regression: create, edit and delete converge in every order', () => {
    // This is the case that row-level versioning gets wrong. With one version
    // per row, a late-arriving edit can only guess whether it may still set
    // `description`, and the guess depends on arrival order — so
    // create→edit→delete and create→delete→edit disagreed permanently.
    const asha = device('aaa', 1_000);
    const ravi = device('bbb', 1_000);

    const create = asha.edit('e1', { description: 'Dinner', deleted: 0 });
    asha.advance(10);
    const edit = asha.edit('e1', { description: 'Renamed' });
    ravi.advance(80);
    const remove = ravi.edit('e1', { deleted: 1 });

    const expected = { description: 'Renamed', deleted: 1 };
    for (const order of [
      [create, edit, remove],
      [create, remove, edit],
      [edit, create, remove],
      [edit, remove, create],
      [remove, create, edit],
      [remove, edit, create],
    ]) {
      expect(get(rowsFrom(...order), 'e1')).toMatchObject(expected);
    }
  });

  it('falls back to the row version for a field with no recorded writer', () => {
    // Rows written before field clocks existed have none. The row version is
    // an upper bound on when any of their fields was written, so an older
    // operation must not overwrite them.
    const asha = device('aaa', 5_000);
    const legacy: MergeableRow = {
      id: 'e1',
      description: 'Dinner',
      hlc: '000000000009000:00000:zzz',
      field_hlc: {},
    };
    const stale = asha.edit('e1', { description: 'Should not win' });

    expect(applyOperation(legacy, stale)).toMatchObject({ outcome: 'ignored-older' });
  });
});
