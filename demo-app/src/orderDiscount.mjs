export class PromoValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PromoValidationError';
  }
}

const DEFAULT_PROMO_CATALOG = {
  SAVE10: { percentOff: 10, minSubtotal: 20, expiresAt: '2099-12-31T23:59:59.000Z', active: true },
  SAVE20: { percentOff: 20, minSubtotal: 100, expiresAt: '2099-12-31T23:59:59.000Z', active: true },
  EXPIRED50: { percentOff: 50, minSubtotal: 0, expiresAt: '2020-01-01T00:00:00.000Z', active: true },
  DISABLED15: { percentOff: 15, minSubtotal: 0, expiresAt: '2099-12-31T23:59:59.000Z', active: false },
};

function roundCurrency(value) {
  return Math.round((value + Number.EPSILON * Math.abs(value)) * 100) / 100;
}

/**
 * Calculates discounted checkout totals for an order.
 *
 * Acceptance Criteria:
 * - AC-1: Apply percentage promo discount when subtotal meets minSubtotal, capping at subtotal.
 * - AC-2: Reject negative subtotals, invalid tax rates, and unknown/inactive/expired promo codes.
 * - AC-3: Compute discounted subtotal, tax, and grand total rounded accurately to 2 decimal places.
 */
export function calculateCheckoutTotal({
  subtotal,
  promoCode,
  taxRate = 0,
  now = new Date(),
  promoCatalog = DEFAULT_PROMO_CATALOG,
}) {
  if (typeof subtotal !== 'number' || !Number.isFinite(subtotal) || subtotal < 0) {
    throw new PromoValidationError('Order subtotal must be a non-negative finite number.');
  }

  if (typeof taxRate !== 'number' || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) {
    throw new PromoValidationError('Tax rate must be between 0 and 1.');
  }

  let discountAmount = 0;
  let appliedPromo = null;

  if (promoCode !== undefined && promoCode !== null && String(promoCode).trim() !== '') {
    const normalizedCode = String(promoCode).trim().toUpperCase();
    const promo = promoCatalog[normalizedCode];
    if (!promo) {
      throw new PromoValidationError(`Unknown promo code: ${normalizedCode}`);
    }
    if (!promo.active) {
      throw new PromoValidationError(`Promo code ${normalizedCode} is inactive.`);
    }
    if (Date.parse(promo.expiresAt) < now.getTime()) {
      throw new PromoValidationError(`Promo code ${normalizedCode} has expired.`);
    }
    if (subtotal < promo.minSubtotal) {
      throw new PromoValidationError(
        `Promo code ${normalizedCode} requires a minimum subtotal of ${promo.minSubtotal}.`
      );
    }

    discountAmount = roundCurrency(Math.min(subtotal, (subtotal * promo.percentOff) / 100));
    appliedPromo = normalizedCode;
  }

  const discountedSubtotal = roundCurrency(subtotal - discountAmount);
  const taxAmount = roundCurrency(discountedSubtotal * taxRate);
  const total = roundCurrency(discountedSubtotal + taxAmount);

  return {
    subtotal: roundCurrency(subtotal),
    appliedPromo,
    discountAmount,
    discountedSubtotal,
    taxAmount,
    total,
  };
}
