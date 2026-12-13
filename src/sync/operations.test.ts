import { describe, expect, it } from 'vitest';
import { buildOperation, diffFields, isEmptyOperation } from './operations';

describe('diffFields()', () => {
  it('treats every field of a new row as changed', () => {
    expect(diffFields(undefined, { name: 'Goa trip', emoji: '🏖️' })).toEqual({
      name: 'Goa trip',
      emoji: '🏖️',
    });
  });

  it('returns only the fields that actually differ', () => {
    const before = { name: 'Goa trip', emoji: '🏖️', deleted: 0 };
    const after = { name: 'Goa 2027', emoji: '🏖️', deleted: 0 };
    expect(diffFields(before, after)).toEqual({ name: 'Goa 2027' });
  });

  it('returns nothing when the row is unchanged', () => {
    const row = { name: 'Goa trip', deleted: 0 };
    expect(diffFields(row, { ...row })).toEqual({});
    expect(isEmptyOperation(diffFields(row, { ...row }))).toBe(true);
  });

  it('never emits id or hlc, which would let an op rewrite identity or version', () => {
    const changed = diffFields(undefined, {
      id: 'g1',
      hlc: '000000000000001:00000:dev',
      name: 'Goa trip',
    });
    expect(changed).toEqual({ name: 'Goa trip' });
  });

  it('records a soft delete as an ordinary field change', () => {
    expect(diffFields({ deleted: 0 }, { deleted: 1 })).toEqual({ deleted: 1 });
  });

  it('records a field being cleared to null, but skips undefined', () => {
    expect(diffFields({ note: 'split later' }, { note: null })).toEqual({ note: null });
    expect(diffFields({ note: 'split later' }, { note: undefined })).toEqual({});
  });

  it('distinguishes 0 and empty string from absent', () => {
    expect(diffFields({ amount_paise: 100 }, { amount_paise: 0 })).toEqual({ amount_paise: 0 });
    expect(diffFields({ note: 'x' }, { note: '' })).toEqual({ note: '' });
  });
});

describe('buildOperation()', () => {
  const base = {
    table: 'groups',
    rowId: 'g1',
    changedFields: { name: 'Goa trip' },
    hlc: '000001734567890123:00000:dev-a',
    deviceId: 'dev-a',
    userId: 'u1',
    groupId: 'g1',
    now: () => new Date('2026-12-13T09:41:00.000Z'),
  } as const;

  it('packages a change into a complete operation', () => {
    const op = buildOperation(base);
    expect(op).toMatchObject({
      table: 'groups',
      row_id: 'g1',
      changed_fields: { name: 'Goa trip' },
      hlc: base.hlc,
      device_id: 'dev-a',
      user_id: 'u1',
      group_id: 'g1',
      created_at: '2026-12-13T09:41:00.000Z',
    });
    expect(op.op_id).toMatch(/\S/);
  });

  it('gives every operation a distinct id, the server’s idempotency key', () => {
    const ids = new Set(Array.from({ length: 100 }, () => buildOperation(base).op_id));
    expect(ids.size).toBe(100);
  });

  it('allows a null group for rows that belong to no group', () => {
    expect(buildOperation({ ...base, table: 'users', groupId: null }).group_id).toBeNull();
  });
});
