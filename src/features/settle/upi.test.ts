import { afterEach, describe, expect, it, vi } from 'vitest';
import { signedPaise, type Paise } from '@/lib/money';
import {
  UpiLinkError,
  buildUpiLink,
  canOpenUpiLinks,
  defaultSettlementNote,
  isValidUpiId,
} from '@/features/settle/upi';

const p = (value: number): Paise => signedPaise(value);

/** Parse a upi:// link's query string into a map. */
function params(link: string): Record<string, string> {
  const query = link.slice(link.indexOf('?') + 1);
  return Object.fromEntries(
    query.split('&').map((pair) => {
      const [key = '', value = ''] = pair.split('=');
      return [key, decodeURIComponent(value)];
    }),
  );
}

describe('buildUpiLink()', () => {
  it('builds a link in the shape UPI apps expect', () => {
    const link = buildUpiLink({
      payeeUpiId: 'asha@okaxis',
      payeeName: 'Asha',
      amount: p(123_450),
      note: 'Goa trip settle up',
    });

    expect(link.startsWith('upi://pay?')).toBe(true);
    expect(params(link)).toEqual({
      pa: 'asha@okaxis',
      pn: 'Asha',
      am: '1234.50',
      cu: 'INR',
      tn: 'Goa trip settle up',
    });
  });

  it('always sends two decimal places and no grouping separators', () => {
    expect(
      params(buildUpiLink({ payeeUpiId: 'asha@ybl', payeeName: 'Asha', amount: p(100) })).am,
    ).toBe('1.00');
    expect(
      params(buildUpiLink({ payeeUpiId: 'asha@ybl', payeeName: 'Asha', amount: p(5) })).am,
    ).toBe('0.05');
    // ₹1,23,456 must not become "1,23,456.00" — apps reject the commas.
    expect(
      params(buildUpiLink({ payeeUpiId: 'asha@ybl', payeeName: 'Asha', amount: p(12_345_600) })).am,
    ).toBe('123456.00');
  });

  it('omits the note when there is none', () => {
    const link = buildUpiLink({ payeeUpiId: 'asha@ybl', payeeName: 'Asha', amount: p(100) });
    expect(link).not.toContain('tn=');
  });

  it('encodes spaces as %20, not +, which some apps render literally', () => {
    const link = buildUpiLink({
      payeeUpiId: 'asha@okaxis',
      payeeName: 'Asha Kumar',
      amount: p(100),
    });
    expect(link).toContain('pn=Asha%20Kumar');
    expect(link).not.toContain('+');
  });

  it('strips characters that break the note, and caps its length', () => {
    const link = buildUpiLink({
      payeeUpiId: 'asha@ybl',
      payeeName: 'Asha',
      amount: p(100),
      note: 'Dinner @ Pind! #goa  (50%)',
    });
    expect(params(link).tn).toBe('Dinner Pind goa 50');

    const long = buildUpiLink({
      payeeUpiId: 'asha@ybl',
      payeeName: 'Asha',
      amount: p(100),
      note: 'x'.repeat(200),
    });
    expect(params(long).tn?.length).toBe(50);
  });

  it('lowercases the VPA, since UPI handles are case-insensitive', () => {
    expect(
      params(buildUpiLink({ payeeUpiId: 'Asha@OkAxis', payeeName: 'Asha', amount: p(100) })).pa,
    ).toBe('asha@okaxis');
  });

  it.each(['', 'asha', 'asha@', '@okaxis', 'asha@123', 'not an id'])(
    'refuses the malformed VPA %o',
    (payeeUpiId) => {
      expect(() => buildUpiLink({ payeeUpiId, payeeName: 'Asha', amount: p(100) })).toThrow(
        UpiLinkError,
      );
    },
  );

  it('refuses a zero or negative amount', () => {
    expect(() => buildUpiLink({ payeeUpiId: 'asha@ybl', payeeName: 'Asha', amount: p(0) })).toThrow(
      /greater than/,
    );
    expect(() =>
      buildUpiLink({ payeeUpiId: 'asha@ybl', payeeName: 'Asha', amount: p(-100) }),
    ).toThrow(UpiLinkError);
  });

  it('refuses a payee with no usable name', () => {
    expect(() =>
      buildUpiLink({ payeeUpiId: 'asha@ybl', payeeName: '   ', amount: p(100) }),
    ).toThrow(/needs a name/);
  });
});

describe('isValidUpiId()', () => {
  it('accepts real-world handles and rejects junk', () => {
    expect(isValidUpiId('9876543210@paytm')).toBe(true);
    expect(isValidUpiId('ravi.kumar@ybl')).toBe(true);
    expect(isValidUpiId('ravi')).toBe(false);
  });
});

describe('canOpenUpiLinks()', () => {
  // jsdom does not implement navigator.maxTouchPoints, so define it rather
  // than spy on a getter that does not exist.
  const setMaxTouchPoints = (value: number): void => {
    Object.defineProperty(navigator, 'maxTouchPoints', {
      configurable: true,
      get: () => value,
    });
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is true on a touch device with a coarse pointer', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('coarse') }));
    setMaxTouchPoints(5);
    expect(canOpenUpiLinks()).toBe(true);
  });

  it('is false on a desktop, which would do nothing with a upi:// link', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    setMaxTouchPoints(0);
    expect(canOpenUpiLinks()).toBe(false);
  });
});

describe('defaultSettlementNote()', () => {
  it('builds a note that survives sanitising', () => {
    expect(defaultSettlementNote('Goa trip')).toBe('Goa trip settle up');
    expect(defaultSettlementNote('Flat 302 🏠')).toBe('Flat 302 settle up');
  });
});
