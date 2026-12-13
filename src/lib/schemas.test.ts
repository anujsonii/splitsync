import { describe, expect, it } from 'vitest';
import {
  addMemberSchema,
  amountInputSchema,
  createGroupSchema,
  dateSchema,
  emojiSchema,
  expenseFormSchema,
  profileSchema,
  upiIdSchema,
} from './schemas';

describe('amountInputSchema', () => {
  it('converts typed rupees straight to paise', () => {
    expect(amountInputSchema.parse('1,250.50')).toBe(125_050);
    expect(amountInputSchema.parse('₹450')).toBe(45_000);
  });

  it('rejects zero and malformed amounts with a readable message', () => {
    expect(amountInputSchema.safeParse('0').success).toBe(false);
    const result = amountInputSchema.safeParse('abc');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/valid amount/);
    }
  });
});

describe('upiIdSchema', () => {
  it.each(['asha@okaxis', '9876543210@paytm', 'ravi.kumar@ybl', 'a_b-c@okhdfcbank'])(
    'accepts %s',
    (value) => {
      expect(upiIdSchema.parse(value)).toBe(value.toLowerCase());
    },
  );

  it.each(['', 'asha', 'asha@', '@okaxis', 'a@b', 'asha@123', 'has space@okaxis'])(
    'rejects %o',
    (value) => {
      expect(upiIdSchema.safeParse(value).success).toBe(false);
    },
  );

  it('normalises case, since UPI handles are case-insensitive', () => {
    expect(upiIdSchema.parse('Asha@OkAxis')).toBe('asha@okaxis');
  });
});

describe('emojiSchema', () => {
  it.each(['🏖️', '🍕', '🏠', '👨‍👩‍👧'])('accepts %s', (value) => {
    expect(emojiSchema.safeParse(value).success).toBe(true);
  });

  it.each(['', 'ab', 'x'])('rejects %o', (value) => {
    expect(emojiSchema.safeParse(value).success).toBe(false);
  });
});

describe('dateSchema', () => {
  it('accepts an ISO calendar date', () => {
    expect(dateSchema.parse('2026-12-13')).toBe('2026-12-13');
  });

  it.each(['13-12-2026', '2026/12/13', '2026-13-45', ''])('rejects %o', (value) => {
    expect(dateSchema.safeParse(value).success).toBe(false);
  });
});

describe('createGroupSchema', () => {
  it('trims the name', () => {
    expect(createGroupSchema.parse({ name: '  Goa trip  ', emoji: '🏖️' })).toEqual({
      name: 'Goa trip',
      emoji: '🏖️',
    });
  });

  it('rejects a blank or oversized name', () => {
    expect(createGroupSchema.safeParse({ name: '   ', emoji: '🏖️' }).success).toBe(false);
    expect(createGroupSchema.safeParse({ name: 'x'.repeat(61), emoji: '🏖️' }).success).toBe(false);
  });
});

describe('addMemberSchema', () => {
  it('accepts a guest with only a name', () => {
    expect(addMemberSchema.parse({ kind: 'guest', name: 'Asha' })).toEqual({
      kind: 'guest',
      name: 'Asha',
    });
  });

  it('accepts an invite with an email', () => {
    expect(addMemberSchema.parse({ kind: 'invite', email: 'Asha@Example.com' })).toEqual({
      kind: 'invite',
      email: 'asha@example.com',
    });
  });

  it('makes "neither" and "both" unrepresentable', () => {
    expect(addMemberSchema.safeParse({ kind: 'guest' }).success).toBe(false);
    expect(addMemberSchema.safeParse({ kind: 'invite', email: 'not-an-email' }).success).toBe(
      false,
    );
  });
});

describe('expenseFormSchema', () => {
  const valid = {
    description: 'Dinner at Pind',
    amount: '2,450.50',
    paid_by_member_id: 'm1',
    split_type: 'equal',
    category: 'food',
    date: '2026-12-13',
  };

  it('parses a complete form and converts the amount to paise', () => {
    const parsed = expenseFormSchema.parse(valid);
    expect(parsed.amount).toBe(245_050);
    expect(parsed.description).toBe('Dinner at Pind');
  });

  it('requires someone to have paid', () => {
    expect(expenseFormSchema.safeParse({ ...valid, paid_by_member_id: '' }).success).toBe(false);
  });

  it('rejects an unknown split type or category', () => {
    expect(expenseFormSchema.safeParse({ ...valid, split_type: 'magic' }).success).toBe(false);
    expect(expenseFormSchema.safeParse({ ...valid, category: 'crypto' }).success).toBe(false);
  });
});

describe('profileSchema', () => {
  it('allows empty optional fields', () => {
    expect(profileSchema.parse({ name: 'Asha', email: '', upi_id: '' })).toEqual({
      name: 'Asha',
      email: '',
      upi_id: '',
    });
  });

  it('still validates them when filled in', () => {
    expect(profileSchema.safeParse({ name: 'Asha', upi_id: 'nope' }).success).toBe(false);
  });
});
