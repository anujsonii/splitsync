import { describe, expect, it } from 'vitest';
import {
  EMPTY_RECEIPT,
  parseReceipt,
  receiptTotal,
  reconciliation,
} from '@/features/receipts/parse';
import { paise } from '@/lib/money';

/**
 * The fixtures are written the way OCR actually returns them — inconsistent
 * spacing, a header, a footer, and the occasional misread character — rather
 * than as tidy input the parser is guaranteed to handle.
 */

const DOSA_PLAZA = `
        DOSA PLAZA
   MG Road, Bengaluru
GSTIN: 29ABCDE1234F1Z5
Invoice No: 4471
Date: 13/12/2026   Time: 20:14
--------------------------------
Item                Qty    Amount
--------------------------------
2 x Masala Dosa          240.00
1 x Paneer Butter Masala 280.00
3 Butter Naan            150.00
Filter Coffee             60.00
--------------------------------
SUB TOTAL                730.00
CGST 2.5%                 18.25
SGST 2.5%                 18.25
--------------------------------
TOTAL                    766.50
Cash                     800.00
Change                    33.50
--------------------------------
     Thank you, visit again!
`;

describe('parseReceipt() — a realistic bill', () => {
  const receipt = parseReceipt(DOSA_PLAZA);

  it('finds every item and nothing else', () => {
    expect(receipt.items.map((item) => item.name)).toEqual([
      'Masala Dosa',
      'Paneer Butter Masala',
      'Butter Naan',
      'Filter Coffee',
    ]);
  });

  it('reads the line total, not the unit price', () => {
    expect(receipt.items[0]).toMatchObject({ quantity: 2, amount: paise(24_000) });
    expect(receipt.items[2]).toMatchObject({ quantity: 3, amount: paise(15_000) });
  });

  it('defaults to a quantity of one', () => {
    expect(receipt.items[3]).toMatchObject({ name: 'Filter Coffee', quantity: 1 });
  });

  it('sums both halves of GST', () => {
    expect(receipt.tax).toBe(paise(3_650));
  });

  it('separates the subtotal from the total', () => {
    expect(receipt.subtotal).toBe(paise(73_000));
    expect(receipt.total).toBe(paise(76_650));
  });

  it('does not mistake the cash tendered or the change for items', () => {
    const names = receipt.items.map((item) => item.name.toLowerCase());
    expect(names).not.toContain('cash');
    expect(names).not.toContain('change');
  });

  it('keeps the header and footer out of the item list', () => {
    const names = receipt.items.map((item) => item.name);
    expect(names).not.toContain('DOSA PLAZA');
    expect(names.some((name) => name.includes('GSTIN'))).toBe(false);
  });

  it('reconciles against the printed total', () => {
    expect(reconciliation(receipt).balanced).toBe(true);
  });
});

describe('amount reading', () => {
  it('ignores a leading quantity when looking for the amount', () => {
    // The worst possible failure: charging ₹2 for a ₹240 order.
    const [item] = parseReceipt('2 x Masala Dosa  240.00').items;
    expect(item?.amount).toBe(paise(24_000));
  });

  it('accepts Indian digit grouping', () => {
    const [item] = parseReceipt('Banquet Hall Booking   1,25,000.00').items;
    expect(item?.amount).toBe(paise(12_500_000));
  });

  it('accepts western digit grouping', () => {
    const [item] = parseReceipt('Catering   12,500.00').items;
    expect(item?.amount).toBe(paise(1_250_000));
  });

  it('reads a decimal comma as a decimal, not a thousands separator', () => {
    const [item] = parseReceipt('Chai   12,50').items;
    expect(item?.amount).toBe(paise(1_250));
  });

  it('keeps a thousands comma as a thousands separator', () => {
    const [item] = parseReceipt('Dinner   1,250').items;
    expect(item?.amount).toBe(paise(125_000));
  });

  it('strips a rupee symbol or prefix', () => {
    expect(parseReceipt('Lassi  ₹80.00').items[0]?.amount).toBe(paise(8_000));
    expect(parseReceipt('Lassi  Rs. 80.00').items[0]?.amount).toBe(paise(8_000));
    expect(parseReceipt('Lassi  INR 80').items[0]?.amount).toBe(paise(8_000));
  });

  it('tolerates a trailing /- ', () => {
    expect(parseReceipt('Thali  250/-').items[0]?.amount).toBe(paise(25_000));
  });

  it('treats a whole number as whole rupees', () => {
    expect(parseReceipt('Water Bottle  20').items[0]?.amount).toBe(paise(2_000));
  });
});

describe('classification', () => {
  it('reads a tax rate without mistaking it for the amount', () => {
    // `CGST 2.5% 22.50` must be 22.50, never 2.50.
    expect(parseReceipt('CGST 2.5%   22.50').tax).toBe(paise(2_250));
  });

  it('recognises every common tax label', () => {
    for (const label of ['CGST', 'SGST', 'IGST', 'GST', 'VAT', 'Service Charge', 'Cess']) {
      expect(parseReceipt(`${label}  10.00`).tax).toBe(paise(1_000));
    }
  });

  it('treats tax before total, so "TOTAL TAX" is not the grand total', () => {
    const receipt = parseReceipt('TOTAL TAX   40.00');
    expect(receipt.tax).toBe(paise(4_000));
    expect(receipt.total).toBeNull();
  });

  it('survives OCR losing the space in SUB TOTAL', () => {
    expect(parseReceipt('SUBTOTAL  500.00').subtotal).toBe(paise(50_000));
    expect(parseReceipt('SUB TOTAL  500.00').subtotal).toBe(paise(50_000));
  });

  it('survives a zero misread as the letter O in SUBTOTAL', () => {
    expect(parseReceipt('SUBT0TAL  500.00').subtotal).toBe(paise(50_000));
  });

  it('takes the last total when several are printed', () => {
    const receipt = parseReceipt('TOTAL 500.00\nGRAND TOTAL 550.00');
    expect(receipt.total).toBe(paise(55_000));
  });

  it('records a discount as a positive amount to subtract', () => {
    const receipt = parseReceipt('Pizza 500.00\nDiscount 50.00');
    expect(receipt.discount).toBe(paise(5_000));
    expect(receiptTotal(receipt)).toBe(paise(45_000));
  });

  it('does not treat a percentage in a product name as a tax rate', () => {
    const [item] = parseReceipt('20% Off Combo Meal   399.00').items;
    expect(item?.amount).toBe(paise(39_900));
  });
});

describe('rejecting noise', () => {
  it('drops a line whose label has no letters', () => {
    // An item code or a date must never become a line on someone's bill.
    expect(parseReceipt('12/04   250.00').items).toHaveLength(0);
    expect(parseReceipt('#4471   88').items).toHaveLength(0);
  });

  it('drops a line with no amount at all', () => {
    const receipt = parseReceipt('Thank you for dining with us');
    expect(receipt.items).toHaveLength(0);
    expect(receipt.unparsed).toContain('Thank you for dining with us');
  });

  it('keeps a GSTIN out of the items even though it ends in digits', () => {
    expect(parseReceipt('GSTIN: 29ABCDE1234F1Z5').items).toHaveLength(0);
  });

  it('returns an empty receipt for empty or whitespace input', () => {
    expect(parseReceipt('')).toEqual(EMPTY_RECEIPT);
    expect(parseReceipt('   \n\n  \t ')).toEqual(EMPTY_RECEIPT);
  });

  it('never invents an item from a column header', () => {
    const receipt = parseReceipt('Item    Qty    Amount\nDosa   2   120.00');
    expect(receipt.items.map((item) => item.name)).toEqual(['Dosa']);
  });
});

describe('name tidying', () => {
  it('removes dot leaders', () => {
    expect(parseReceipt('Masala Dosa......... 120.00').items[0]?.name).toBe('Masala Dosa');
  });

  it('collapses runs of spaces', () => {
    expect(parseReceipt('Paneer    Tikka     260.00').items[0]?.name).toBe('Paneer Tikka');
  });

  it('keeps meaningful punctuation inside a name', () => {
    expect(parseReceipt('Coke (300ml)  60.00').items[0]?.name).toBe('Coke (300ml)');
  });

  it('reads a quantity printed after the name', () => {
    expect(parseReceipt('Butter Naan x3   150.00').items[0]).toMatchObject({
      name: 'Butter Naan',
      quantity: 3,
    });
  });
});

describe('receiptTotal()', () => {
  it('trusts the printed total over the arithmetic', () => {
    // The printed total includes rounding the parser cannot see, and it is
    // what the card was actually charged.
    const receipt = parseReceipt('Dosa 100.00\nCGST 2.5% 2.50\nTOTAL 103.00');
    expect(receiptTotal(receipt)).toBe(paise(10_300));
  });

  it('reconstructs a total when none was printed', () => {
    const receipt = parseReceipt('Dosa 100.00\nIdli 50.00\nCGST 2.5% 3.75');
    expect(receiptTotal(receipt)).toBe(paise(15_375));
  });

  it('reports the gap when items do not add up to the total', () => {
    // A missed line is the normal failure, and the user is the only one who
    // can see the paper — so the gap is surfaced, not silently absorbed.
    const receipt = parseReceipt('Dosa 100.00\nTOTAL 250.00');
    const check = reconciliation(receipt);
    expect(check.balanced).toBe(false);
    expect(check.difference).toBe(paise(15_000));
  });
});
