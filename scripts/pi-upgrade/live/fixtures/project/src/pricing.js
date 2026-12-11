/**
 * Applies a percentage discount and returns the price in cents.
 * Prices are integers in cents; discounts are whole percents (0–100).
 */
export function applyDiscount(priceCents, discountPercent) {
	if (discountPercent < 0 || discountPercent > 100) {
		throw new RangeError("discount must be between 0 and 100")
	}
	// BUG: subtracts the percent as cents instead of a percentage of the price.
	return priceCents - discountPercent
}

/** Sums line items ({ priceCents, qty }) into a cart total in cents. */
export function cartTotal(items) {
	return items.reduce((sum, item) => sum + item.priceCents, 0)
}
