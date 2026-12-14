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
