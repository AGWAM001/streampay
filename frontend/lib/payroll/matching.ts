export type InvoiceClassification = "matched" | "under-billed" | "over-billed";

export function streamedDuringPeriod(
  deposit: bigint,
  streamStart: number,
  streamEnd: number,
  periodStart: number,
  periodEnd: number
): bigint {
  if (
    deposit < 0n ||
    !Number.isSafeInteger(streamStart) ||
    !Number.isSafeInteger(streamEnd) ||
    !Number.isSafeInteger(periodStart) ||
    !Number.isSafeInteger(periodEnd) ||
    streamEnd <= streamStart ||
    periodEnd <= periodStart
  ) {
    throw new RangeError("Invalid stream amount or invoice period");
  }

  const start = Math.max(streamStart, periodStart);
  const end = Math.min(streamEnd, periodEnd);
  if (end <= start) return 0n;

  // Difference of cumulative floors avoids floating-point arithmetic and
  // ensures adjacent invoice windows do not double-count fractional units.
  const duration = BigInt(streamEnd - streamStart);
  const cumulativeAt = (timestamp: number) =>
    (deposit * BigInt(timestamp - streamStart)) / duration;
  return cumulativeAt(end) - cumulativeAt(start);
}

export function matchInvoice(
  invoiceAmount: bigint,
  streamedAmount: bigint,
  tolerance = 1n
) {
  if (invoiceAmount < 0n || streamedAmount < 0n || tolerance < 0n) {
    throw new RangeError("Invoice amount, streamed amount, and tolerance must be non-negative");
  }

  const variance = invoiceAmount - streamedAmount;
  // Convert only the final scaled ratio to Number; all monetary arithmetic
  // and the tolerance comparison remain exact bigint operations.
  const variancePercent =
    streamedAmount === 0n
      ? variance === 0n ? 0 : null
      : Number((variance * 10_000n) / streamedAmount) / 100;

  return {
    variance,
    variancePercent,
    classification:
      variance > tolerance
        ? ("over-billed" as const)
        : variance < -tolerance
          ? ("under-billed" as const)
          : ("matched" as const),
  };
}
