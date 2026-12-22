// The bootloader uses native SYS only below the prepayment, including
// the equality case in the credit-funded path.
export function withdrawalQuote(credit: bigint, fee?: bigint) {
  if (fee === undefined || fee <= 0n || credit < 0n) return undefined;
  if (credit < fee) return { source: "native", maximum: credit } as const;
  const reserve = credit > fee * 2n ? fee * 2n : fee;
  return { source: "credit", maximum: credit - reserve } as const;
}

export type ReviewedWithdrawal = { amount: bigint; source: "credit" | "native" };

export function checkWithdrawal(review: ReviewedWithdrawal | undefined, credit: bigint, fee: bigint) {
  const quote = withdrawalQuote(credit, fee);
  if (!review || !quote || review.amount <= 0n || review.amount > quote.maximum || quote.source !== review.source) {
    throw new Error("The available credit or fee changed. Refresh the fee and review the withdrawal again.");
  }
}
