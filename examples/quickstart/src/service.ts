/**
 * Disposable calculation service for verification testing.
 */
export function calculateBudget(base: number, taxRate: number): number {
  if (base < 0 || taxRate < 0) {
    throw new Error("Negative amounts not allowed");
  }
  return base * (1 + taxRate);
}
