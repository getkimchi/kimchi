import assert from "node:assert/strict"
import { test } from "node:test"
import { applyDiscount, cartTotal } from "./src/pricing.js"

test("applyDiscount takes a percentage of the price", () => {
	assert.equal(applyDiscount(10_000, 25), 7_500)
	assert.equal(applyDiscount(999, 10), 899)
	assert.equal(applyDiscount(500, 0), 500)
	assert.equal(applyDiscount(500, 100), 0)
})

test("applyDiscount rejects out-of-range discounts", () => {
	assert.throws(() => applyDiscount(100, 101), RangeError)
})

test("cartTotal multiplies by quantity", () => {
	assert.equal(
		cartTotal([
			{ priceCents: 250, qty: 2 },
			{ priceCents: 100, qty: 3 },
		]),
		800,
	)
})
