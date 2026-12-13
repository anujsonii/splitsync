import { describe, expect, it } from 'vitest';
import {
  balancesToCsv,
  escapeCell,
  expensesToCsv,
  exportFilename,
  toCsv,
} from '@/features/export/csv';
import { paise, signedPaise, type Paise } from '@/lib/money';
import type { ExpenseRow, ExpenseSplitRow, SettlementRow } from '@/db/types';

const meta = {
  hlc: '000000000000001:00000:dev',
  field_hlc: {},
  updated_by: 'u1',
  updated_at: '2026-12-13T09:00:00.000Z',
  deleted: 0 as const,
};

const names = new Map([
  ['m1', 'Asha'],
  ['m2', 'Ravi'],
]);

const expense = (overrides: Partial<ExpenseRow> = {}): ExpenseRow => ({
  id: 'e1',
  group_id: 'g1',
  description: 'Dinner',
  amount_paise: paise(50_000),
  currency: 'INR',
  paid_by_member_id: 'm1',
  split_type: 'equal',
  date: '2026-12-13',
  category: 'food',
  receipt_image: null,
  created_by: 'u1',
  created_at: '2026-12-13T09:00:00.000Z',
  ...meta,
  ...overrides,
});

const split = (memberId: string, amount: number, expenseId = 'e1'): ExpenseSplitRow => ({
  id: `${expenseId}-${memberId}`,
  expense_id: expenseId,
  group_id: 'g1',
  member_id: memberId,
  amount_paise: paise(amount),
  ...meta,
});

const settlement = (overrides: Partial<SettlementRow> = {}): SettlementRow => ({
  id: 's1',
  group_id: 'g1',
  from_member_id: 'm2',
  to_member_id: 'm1',
  amount_paise: paise(25_000),
  method: 'upi',
  note: null,
  created_at: '2026-12-14T09:00:00.000Z',
  created_by: 'u1',
  ...meta,
  ...overrides,
});

const base = { groupName: 'Goa', names };

describe('escapeCell()', () => {
  it('leaves an ordinary value alone', () => {
    expect(escapeCell('Dinner')).toBe('Dinner');
  });

  it('quotes a value containing a comma', () => {
    expect(escapeCell('Dinner, drinks')).toBe('"Dinner, drinks"');
  });

  it('doubles internal quotes', () => {
    expect(escapeCell('He said "hi"')).toBe('"He said ""hi"""');
  });

  it('quotes a value containing a newline', () => {
    expect(escapeCell('line one\nline two')).toBe('"line one\nline two"');
  });

  describe('formula injection', () => {
    // A group member can name an expense `=HYPERLINK(...)`. Unescaped, that
    // cell is *executed* when somebody else opens the file in Excel — a path
    // from typing in a shared group to running something on another machine.
    it('neutralises a leading equals sign', () => {
      expect(escapeCell('=1+1')).toBe("'=1+1");
    });

    it('neutralises every leading trigger character', () => {
      for (const trigger of ['=', '+', '-', '@']) {
        expect(escapeCell(`${trigger}cmd`).startsWith("'")).toBe(true);
      }
    });

    it('neutralises a classic command payload', () => {
      const payload = "=cmd|' /C calc'!A0";
      const escaped = escapeCell(payload);
      expect(escaped.startsWith("'")).toBe(true);
      // Still quoted too, because the payload contains a comma-free but
      // quote-bearing string.
      expect(escaped).toContain('cmd');
    });

    it('leaves an equals sign in the middle of a value alone', () => {
      // Only a *leading* trigger is dangerous, and prefixing every value
      // would put a stray apostrophe in front of ordinary text.
      expect(escapeCell('a=b')).toBe('a=b');
    });

    it('does not mangle a negative number written as text', () => {
      // A leading minus is a trigger, so this is prefixed. That is the
      // trade-off: safety over a tidy-looking negative in one column. The
      // amount columns are generated, not user text, and negatives there come
      // from `toFixed`, which is covered below.
      expect(escapeCell('-500')).toBe("'-500");
    });
  });
});

describe('toCsv()', () => {
  it('joins rows with CRLF, as RFC 4180 specifies', () => {
    expect(toCsv([['a', 'b'], ['c']])).toBe('a,b\r\nc');
  });

  it('returns an empty string for no rows', () => {
    expect(toCsv([])).toBe('');
  });
});

describe('expensesToCsv()', () => {
  it('writes one row per split, not one per expense', () => {
    // The shape a spreadsheet can filter and pivot. Shares crammed into one
    // cell would look tidier and be unusable.
    const csv = expensesToCsv({
      ...base,
      expenses: [expense()],
      splits: [split('m1', 25_000), split('m2', 25_000)],
      settlements: [],
    });

    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(3); // header + two members
    expect(lines[1]).toContain('Asha');
    expect(lines[2]).toContain('Ravi');
  });

  it('writes amounts as plain decimals a spreadsheet can sum', () => {
    const csv = expensesToCsv({
      ...base,
      expenses: [expense({ amount_paise: paise(12_345_600) })],
      splits: [split('m1', 12_345_600)],
      settlements: [],
    });

    // Not ₹1,23,456.00 — the grouping and symbol would stop it being a number.
    expect(csv).toContain('123456.00');
    expect(csv).not.toContain('₹');
  });

  it('writes exact paise without float drift', () => {
    const csv = expensesToCsv({
      ...base,
      expenses: [expense({ amount_paise: paise(837) })],
      splits: [split('m1', 837)],
      settlements: [],
    });
    expect(csv).toContain('8.37');
  });

  it('resolves member ids to names', () => {
    const csv = expensesToCsv({
      ...base,
      expenses: [expense()],
      splits: [split('m1', 50_000)],
      settlements: [],
    });
    expect(csv).toContain('Asha');
    expect(csv).not.toContain('m1,');
  });

  it('names an unknown member rather than printing a raw id', () => {
    const csv = expensesToCsv({
      ...base,
      expenses: [expense()],
      splits: [split('ghost', 50_000)],
      settlements: [],
    });
    expect(csv).toContain('Unknown member');
  });

  it('omits deleted expenses and deleted splits', () => {
    // Tombstones are how deletion syncs; they must not appear in an export.
    const csv = expensesToCsv({
      ...base,
      expenses: [expense(), expense({ id: 'e2', description: 'Removed', deleted: 1 })],
      splits: [split('m1', 50_000), { ...split('m1', 1, 'e2'), deleted: 1 }],
      settlements: [],
    });

    expect(csv).not.toContain('Removed');
  });

  it('still exports an expense that has no splits', () => {
    // An expense with no splits is a data problem; hiding it from the export
    // would hide the problem.
    const csv = expensesToCsv({
      ...base,
      expenses: [expense({ description: 'Orphan' })],
      splits: [],
      settlements: [],
    });
    expect(csv).toContain('Orphan');
  });

  it('includes settlements, marked as such', () => {
    const csv = expensesToCsv({
      ...base,
      expenses: [],
      splits: [],
      settlements: [settlement()],
    });

    expect(csv).toContain('Settlement');
    expect(csv).toContain('Ravi paid Asha');
    expect(csv).toContain('250.00');
  });

  it('escapes a description that would break the file', () => {
    const csv = expensesToCsv({
      ...base,
      expenses: [expense({ description: 'Dinner, "the good one"' })],
      splits: [split('m1', 50_000)],
      settlements: [],
    });
    expect(csv).toContain('"Dinner, ""the good one"""');
  });

  it('neutralises a malicious description', () => {
    const csv = expensesToCsv({
      ...base,
      expenses: [expense({ description: '=HYPERLINK("http://evil","click")' })],
      splits: [split('m1', 50_000)],
      settlements: [],
    });

    expect(csv).toContain("'=HYPERLINK");
    // The raw formula must not appear at the start of a cell.
    expect(csv).not.toMatch(/(^|,)=HYPERLINK/);
  });

  it('produces a header even with nothing to export', () => {
    const csv = expensesToCsv({ ...base, expenses: [], splits: [], settlements: [] });
    expect(csv.split('\r\n')).toHaveLength(1);
    expect(csv).toContain('Date,Type,Description');
  });
});

describe('balancesToCsv()', () => {
  const p = (value: number): Paise => signedPaise(value);

  it('labels who owes and who is owed', () => {
    const csv = balancesToCsv(
      [
        { member_id: 'm1', net_paise: p(25_000) },
        { member_id: 'm2', net_paise: p(-25_000) },
      ],
      names,
    );

    expect(csv).toContain('Asha,250.00,Is owed');
    expect(csv).toContain("Ravi,'-250.00,Owes");
  });

  it('calls a zero balance settled, not owed', () => {
    const csv = balancesToCsv([{ member_id: 'm1', net_paise: p(0) }], names);
    expect(csv).toContain('Asha,0.00,Settled');
  });
});

describe('exportFilename()', () => {
  it('leads with the date so a folder of exports sorts itself', () => {
    const name = exportFilename('Goa', new Date('2026-12-13T00:00:00Z'));
    expect(name).toBe('splitsync-goa-2026-12-13.csv');
  });

  it('strips characters a filesystem would object to', () => {
    const name = exportFilename('Goa 🏖️ / Trip 2027!', new Date('2026-12-13T00:00:00Z'));
    expect(name).toBe('splitsync-goa-trip-2027-2026-12-13.csv');
  });

  it('falls back to a usable name when the group name has nothing left', () => {
    const name = exportFilename('🏖️🏖️', new Date('2026-12-13T00:00:00Z'));
    expect(name).toBe('splitsync-group-2026-12-13.csv');
  });

  it('truncates an absurdly long name', () => {
    const name = exportFilename('x'.repeat(200), new Date('2026-12-13T00:00:00Z'));
    expect(name.length).toBeLessThan(70);
  });
});
