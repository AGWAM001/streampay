/**
 * SEP-31 transaction status mapping, timeline, and polling (issue #1013).
 *
 * Honesty rules:
 * - `completed` is reported only when the anchor itself returns
 *   `completed`; no local state (payment sent, time elapsed, …) ever
 *   promotes a payout to complete.
 * - `error` and `refunded` are terminal and shown as-is, including the
 *   recipient-rejected-after-payment path, which surfaces as `refunded`
 *   (or `error` with refund details) from the anchor.
 * - Unrecognised anchor statuses map to `unknown`, never to a guessed
 *   progress state, and the raw status is always preserved.
 */

export type Sep31Phase =
  | "pending_sender"
  | "pending_stellar"
  | "pending_receiver"
  | "completed"
  | "error"
  | "refunded"
  | "unknown";

export interface Sep31Refund {
  id: string;
  amount: string;
  fee?: string;
}

export interface Sep31Transaction {
  source: "live_anchor";
  id: string;
  /** Raw anchor status string, preserved verbatim. */
  rawStatus: string;
  phase: Sep31Phase;
  terminal: boolean;
  amountIn?: string;
  amountOut?: string;
  amountFee?: string;
  stellarTransactionId?: string;
  /** Anchor message (e.g. why the recipient was rejected), when given. */
  message?: string;
  /** Anchor-hosted detail/support page, https only. */
  moreInfoUrl?: string;
  refunds: Sep31Refund[];
  refundMemo?: string;
  fetchedAtMs: number;
}

const KNOWN_PHASES: Record<string, Sep31Phase> = {
  pending_sender: "pending_sender",
  pending_stellar: "pending_stellar",
  pending_receiver: "pending_receiver",
  completed: "completed",
  error: "error",
  refunded: "refunded",
  // Anchor needs more sender/customer info before it can proceed; the
  // ball is in the sender's court, but the raw status stays visible.
  pending_customer_info_update: "pending_sender",
  pending_transaction_info_update: "pending_sender",
  // Funds are with the anchor / external rail, awaiting the receiver.
  pending_external: "pending_receiver",
};

export function mapSep31Status(rawStatus: string): Sep31Phase {
  return KNOWN_PHASES[rawStatus.trim().toLowerCase()] ?? "unknown";
}

export function isTerminalPhase(phase: Sep31Phase): boolean {
  return phase === "completed" || phase === "error" || phase === "refunded";
}

const DECIMAL_RE = /^\d+(\.\d+)?$/;
const optDecimal = (v: unknown): string | undefined =>
  typeof v === "string" && DECIMAL_RE.test(v) ? v : undefined;

export function parseSep31Transaction(
  raw: unknown,
  expectedId: string,
  nowMs: number
): Sep31Transaction {
  const tx =
    raw && typeof raw === "object"
      ? ((raw as Record<string, unknown>).transaction as
          | Record<string, unknown>
          | undefined)
      : undefined;
  if (!tx || typeof tx.status !== "string" || !tx.status) {
    throw new Error(
      "Anchor transaction response is malformed (missing status); " +
        "refusing to guess the payout state."
    );
  }
  if (typeof tx.id === "string" && tx.id !== expectedId) {
    throw new Error(
      "Anchor returned a different transaction id than requested; refusing to use it."
    );
  }
  const phase = mapSep31Status(tx.status);
  const refundPayments = (tx.refunds as { payments?: unknown } | undefined)
    ?.payments;
  const refunds: Sep31Refund[] = Array.isArray(refundPayments)
    ? refundPayments
        .filter(
          (p): p is Record<string, unknown> =>
            typeof p === "object" && p !== null
        )
        .map((p) => ({
          id: String(p.id ?? ""),
          amount: optDecimal(p.amount) ?? "0",
          fee: optDecimal(p.fee),
        }))
        .filter((p) => p.id)
    : [];
  let moreInfoUrl: string | undefined;
  if (typeof tx.more_info_url === "string") {
    try {
      const url = new URL(tx.more_info_url);
      if (url.protocol === "https:") moreInfoUrl = tx.more_info_url;
    } catch {
      moreInfoUrl = undefined;
    }
  }
  return {
    source: "live_anchor",
    id: expectedId,
    rawStatus: tx.status,
    phase,
    terminal: isTerminalPhase(phase),
    amountIn: optDecimal(tx.amount_in),
    amountOut: optDecimal(tx.amount_out),
    amountFee: optDecimal(tx.amount_fee),
    stellarTransactionId:
      typeof tx.stellar_transaction_id === "string"
        ? tx.stellar_transaction_id
        : undefined,
    message: typeof tx.message === "string" ? tx.message : undefined,
    moreInfoUrl,
    refunds,
    refundMemo:
      typeof tx.refund_memo === "string" ? tx.refund_memo : undefined,
    fetchedAtMs: nowMs,
  };
}

export interface Sep31TimelineStep {
  phase: Exclude<Sep31Phase, "unknown">;
  state: "done" | "current" | "upcoming" | "failed";
}

const PROGRESS_ORDER: Array<Exclude<Sep31Phase, "unknown">> = [
  "pending_sender",
  "pending_stellar",
  "pending_receiver",
  "completed",
];

/**
 * Timeline steps for the UI. `error`/`refunded` replace the tail of the
 * progress path with a failed terminal step instead of implying the
 * payout is still on its way to `completed`.
 */
export function sep31Timeline(phase: Sep31Phase): Sep31TimelineStep[] {
  if (phase === "error" || phase === "refunded") {
    return [
      { phase: "pending_sender", state: "done" },
      { phase: "pending_stellar", state: "done" },
      { phase, state: "failed" },
    ];
  }
  const currentIndex =
    phase === "unknown" ? -1 : PROGRESS_ORDER.indexOf(phase);
  return PROGRESS_ORDER.map((step, index) => ({
    phase: step,
    state:
      phase === "completed"
        ? "done"
        : index < currentIndex
          ? "done"
          : index === currentIndex
            ? "current"
            : "upcoming",
  }));
}

export interface PollOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** Backoff multiplier per attempt (default 2). */
  factor?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  onUpdate?: (status: Sep31Transaction) => void;
  shouldStop?: () => boolean;
  /** Injectable jitter source in [0,1); default Math.random. */
  random?: () => number;
}

/** Delay before attempt `attempt` (1-based retry count), capped. */
export function backoffDelayMs(
  retry: number,
  options: Pick<PollOptions, "initialDelayMs" | "maxDelayMs" | "factor"> = {}
): number {
  const initial = options.initialDelayMs ?? 2_000;
  const max = options.maxDelayMs ?? 30_000;
  const factor = options.factor ?? 2;
  return Math.min(max, initial * factor ** Math.max(0, retry - 1));
}

/**
 * Polls until a terminal phase or `maxAttempts`, backing off
 * exponentially (with up to +25% jitter) between attempts — including
 * after fetch errors. Exhausting attempts on errors throws rather than
 * presenting a stale status as current; exhausting on a non-terminal
 * status returns that last anchor-reported status.
 */
export async function pollSep31Status(
  fetchStatus: () => Promise<Sep31Transaction>,
  options: PollOptions = {}
): Promise<Sep31Transaction> {
  const maxAttempts = options.maxAttempts ?? 30;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = options.random ?? Math.random;
  let last: Sep31Transaction | null = null;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.shouldStop?.()) {
      if (last) return last;
      throw lastError ?? new Error("Status polling stopped before any anchor response.");
    }
    try {
      const status = await fetchStatus();
      last = status;
      lastError = null;
      options.onUpdate?.(status);
      if (status.terminal || attempt === maxAttempts) return status;
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts) throw err;
    }
    const base = backoffDelayMs(attempt, options);
    await sleep(Math.round(base * (1 + random() * 0.25)));
  }
  // Unreachable: the loop returns or throws on the final attempt.
  throw lastError ?? new Error("Status polling ended without a status.");
}
