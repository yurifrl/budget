/**
 * Pluggy reports balances/amounts as currency-unit floats; the port's unit is
 * integer milliunits. This is the ONE conversion: rounded to whole cents first
 * (Pluggy amounts carry at most 2 decimals; the float noise of `x * 100` is
 * removed), then x10, so rows already stored by earlier syncs compare equal.
 */
export const milliFrom = (amount: number): number => Math.round(amount * 100) * 10;
