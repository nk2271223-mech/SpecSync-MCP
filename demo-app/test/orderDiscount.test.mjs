import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateCheckoutTotal, PromoValidationError } from '../src/orderDiscount.mjs';

test('[AC-1] applies percentage promo discount when subtotal meets minimum threshold', () => {
  const result = calculateCheckoutTotal({
    subtotal: 120,
    promoCode: 'save20',
    taxRate: 0,
    now: new Date('2026-12-14T12:00:00.000Z'),
  });

  assert.equal(result.appliedPromo, 'SAVE20');
  assert.equal(result.discountAmount, 24);
  assert.equal(result.discountedSubtotal, 96);
  assert.equal(result.total, 96);
});

test('[AC-1] supports checkout without a promo code', () => {
  const result = calculateCheckoutTotal({
    subtotal: 50,
    taxRate: 0,
  });

  assert.equal(result.appliedPromo, null);
  assert.equal(result.discountAmount, 0);
  assert.equal(result.total, 50);
});

test('[AC-2] rejects expired, inactive, unknown, and below-threshold promo codes', () => {
  assert.throws(
    () =>
      calculateCheckoutTotal({
        subtotal: 100,
        promoCode: 'EXPIRED50',
        now: new Date('2026-12-14T12:00:00.000Z'),
      }),
    PromoValidationError
  );

  assert.throws(
    () =>
      calculateCheckoutTotal({
        subtotal: 100,
        promoCode: 'DISABLED15',
      }),
    PromoValidationError
  );

  assert.throws(
    () =>
      calculateCheckoutTotal({
        subtotal: 100,
        promoCode: 'NONEXISTENT',
      }),
    PromoValidationError
  );

  assert.throws(
    () =>
      calculateCheckoutTotal({
        subtotal: 15,
        promoCode: 'SAVE10',
      }),
    PromoValidationError
  );

  assert.throws(
    () =>
      calculateCheckoutTotal({
        subtotal: -5,
      }),
    PromoValidationError
  );
});

test('[AC-2] rejects non-finite subtotals', () => {
  // Verify every non-finite numeric subtotal is rejected with PromoValidationError.
  for (const invalidSubtotal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () =>
        calculateCheckoutTotal({
          subtotal: invalidSubtotal,
        }),
      PromoValidationError
    );
  }
});

test('[AC-2] rejects negative, > 1, and non-finite tax rates', () => {
  // Verify out-of-range and non-finite tax rates fail validation against a valid subtotal.
  for (const invalidTaxRate of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () =>
        calculateCheckoutTotal({
          subtotal: 100,
          taxRate: invalidTaxRate,
        }),
      PromoValidationError
    );
  }
});

test('[AC-3] calculates discounted subtotal, tax, and total rounded to two decimal places', () => {
  const result = calculateCheckoutTotal({
    subtotal: 33.33,
    promoCode: 'SAVE10',
    taxRate: 0.0825,
    now: new Date('2026-12-14T12:00:00.000Z'),
  });

  assert.equal(result.discountAmount, 3.33);
  assert.equal(result.discountedSubtotal, 30);
  assert.equal(result.taxAmount, 2.48);
  assert.equal(result.total, 32.48);
});

test('[AC-3] calculates non-integer discountedSubtotal with fractional tax rate', () => {
  const result = calculateCheckoutTotal({
    subtotal: 29.99,
    promoCode: 'SAVE10',
    taxRate: 0.0825,
    now: new Date('2026-12-14T12:00:00.000Z'),
  });

  assert.equal(result.subtotal, 29.99);
  assert.equal(result.discountAmount, 3);
  assert.equal(result.discountedSubtotal, 26.99);
  assert.equal(result.taxAmount, 2.23);
  assert.equal(result.total, 29.22);
});

test('[AC-3] rounds a subtotal with more than two decimal places', () => {
  const result = calculateCheckoutTotal({
    subtotal: 10.129,
    taxRate: 0,
  });

  assert.equal(result.subtotal, 10.13);
  assert.equal(result.discountAmount, 0);
  assert.equal(result.discountedSubtotal, 10.13);
  assert.equal(result.taxAmount, 0);
  assert.equal(result.total, 10.13);
});

test('[AC-3] rounds half-cent boundaries 1.005 and 2.675 half-up', () => {
  const cases = [
    {
      input: { subtotal: 1.005, taxRate: 0 },
      expected: { subtotal: 1.01, discountAmount: 0, discountedSubtotal: 1.01, taxAmount: 0, total: 1.01 },
    },
    {
      input: { subtotal: 2.675, taxRate: 0 },
      expected: { subtotal: 2.68, discountAmount: 0, discountedSubtotal: 2.68, taxAmount: 0, total: 2.68 },
    },
    {
      input: { subtotal: 10, taxRate: 0.1005 },
      expected: { subtotal: 10, discountAmount: 0, discountedSubtotal: 10, taxAmount: 1.01, total: 11.01 },
    },
    {
      input: { subtotal: 10, taxRate: 0.2675 },
      expected: { subtotal: 10, discountAmount: 0, discountedSubtotal: 10, taxAmount: 2.68, total: 12.68 },
    },
  ];

  // Verify half-cent boundary values round up for both subtotal and tax calculations.
  for (const { input, expected } of cases) {
    const result = calculateCheckoutTotal(input);
    assert.equal(result.subtotal, expected.subtotal);
    assert.equal(result.discountAmount, expected.discountAmount);
    assert.equal(result.discountedSubtotal, expected.discountedSubtotal);
    assert.equal(result.taxAmount, expected.taxAmount);
    assert.equal(result.total, expected.total);
  }
});

test('[AC-3] rounds half-cent boundary 35.855 half-up', () => {
  const result = calculateCheckoutTotal({
    subtotal: 35.855,
    taxRate: 0,
  });

  assert.equal(result.subtotal, 35.86);
  assert.equal(result.discountAmount, 0);
  assert.equal(result.discountedSubtotal, 35.86);
  assert.equal(result.taxAmount, 0);
  assert.equal(result.total, 35.86);
});

test('[AC-3] handles zero-subtotal boundary case', () => {
  const result = calculateCheckoutTotal({
    subtotal: 0,
    taxRate: 0.0825,
  });

  assert.equal(result.subtotal, 0);
  assert.equal(result.discountAmount, 0);
  assert.equal(result.discountedSubtotal, 0);
  assert.equal(result.taxAmount, 0);
  assert.equal(result.total, 0);
});
