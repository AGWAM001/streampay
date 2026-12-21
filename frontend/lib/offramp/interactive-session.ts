/**
 * SEP-24 Interactive Session Manager
 *
 * Opens an anchor-hosted interactive page in a named popup, tracks its
 * lifecycle, and detects completion via postMessage, user-close, or timeout.
 *
 * Security model:
 * - Origin of every postMessage is compared against the anchor origin derived
 *   from the interactive URL. Messages from any other origin are silently
 *   ignored (no data leaked or logged).
 * - StreamPay never reads, stores, or logs any form fields or amounts from the
 *   anchor page. Completion triggers a status re-fetch via the caller-supplied
 *   status client; the message payload is never treated as authoritative.
 * - No anchor-specific branches; no KYC/fiat data handling.
 *
 * Popup lifecycle and state machine:
 *   idle → open → completed | abandoned | timed-out | blocked
 *
 * Completion detection (first wins):
 *   1. Valid postMessage from the anchor origin
 *   2. Popup closed by the user (poll interval)
 *   3. Configurable timeout (default: SESSION_TIMEOUT_MS)
 */

/** Default timeout: 30 minutes. Anchors can take a while for KYC steps. */
export const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

/** Poll interval for detecting user-closed popup. */
export const CLOSE_POLL_INTERVAL_MS = 500;

export type SessionState =
  | "idle"
  | "open"
  | "completed"
  | "abandoned"
  | "timed-out"
  | "blocked";

export interface InteractiveSessionConfig {
  /** The interactive URL returned by the anchor's /transactions/withdraw/interactive endpoint. */
  interactiveUrl: string;
  /** The SEP-24 transaction id — used to key session persistence and prevent cross-tab completion. */
  transactionId: string;
  /** Called once when the session settles (regardless of terminal state). */
  onSettle: (state: Exclude<SessionState, "idle" | "open">) => void;
  /** Called on completion to trigger a status re-fetch. Never receives payload data. */
  onComplete: () => void;
  /** Timeout in ms. Defaults to SESSION_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Storage key prefix; defaults to "streampay:sep24:session". */
  storagePrefix?: string;
}

export interface InteractiveSession {
  /** Current state of this session. */
  state: SessionState;
  /** Open the popup (or show redirect fallback if blocked). */
  open(): void;
  /** Manually abort the session. */
  abort(): void;
}

interface ResumableSessionData {
  transactionId: string;
  anchorOrigin: string;
  openedAt: number;
  state: SessionState;
}

/** Extracts the origin from a URL string. Returns null on parse failure. */
export function extractOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Returns the localStorage key for a given transaction id. */
function storageKey(prefix: string, txId: string): string {
  return `${prefix}:${txId}`;
}

/** Saves resumable session data to localStorage. */
function persistSession(prefix: string, data: ResumableSessionData): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey(prefix, data.transactionId), JSON.stringify(data));
  } catch {
    // Ignore storage errors; session simply won't resume on reload.
  }
}

/** Loads persisted session data for a transaction id. */
export function loadPersistedSession(
  transactionId: string,
  prefix = "streampay:sep24:session"
): ResumableSessionData | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(storageKey(prefix, transactionId));
    return raw ? (JSON.parse(raw) as ResumableSessionData) : null;
  } catch {
    return null;
  }
}

/** Removes persisted session data for a transaction id. */
function clearPersistedSession(transactionId: string, prefix: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(storageKey(prefix, transactionId));
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Creates and manages a SEP-24 interactive session.
 *
 * Usage:
 * ```ts
 * const session = createInteractiveSession({
 *   interactiveUrl: anchorResponse.url,
 *   transactionId: anchorResponse.id,
 *   onSettle: (state) => { ... },
 *   onComplete: () => refetchStatus(txId),
 * });
 * session.open();
 * ```
 */
export function createInteractiveSession(config: InteractiveSessionConfig): InteractiveSession {
  const {
    interactiveUrl,
    transactionId,
    onSettle,
    onComplete,
    timeoutMs = SESSION_TIMEOUT_MS,
    storagePrefix = "streampay:sep24:session",
  } = config;

  const anchorOrigin = extractOrigin(interactiveUrl);

  let state: SessionState = "idle";
  let popup: Window | null = null;
  let settled = false;

  let messageListener: ((event: MessageEvent) => void) | null = null;
  let closePollTimer: ReturnType<typeof setInterval> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  function cleanup(): void {
    if (messageListener) {
      window.removeEventListener("message", messageListener);
      messageListener = null;
    }
    if (closePollTimer !== null) {
      clearInterval(closePollTimer);
      closePollTimer = null;
    }
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  }

  function settle(nextState: Exclude<SessionState, "idle" | "open">): void {
    if (settled) return; // Exactly-once guarantee.
    settled = true;
    state = nextState;
    cleanup();
    clearPersistedSession(transactionId, storagePrefix);

    if (nextState === "completed") {
      // Trigger status re-fetch; never trust payload amounts/ids.
      onComplete();
    }
    onSettle(nextState);
  }

  function attachListeners(): void {
    // 1. postMessage listener — origin-checked.
    messageListener = (event: MessageEvent) => {
      // Fail closed: ignore anything not from the exact anchor origin.
      // Also handles subdomain-redirect edge case: origin won't match, so
      // status polling takes over — the UI should explain this.
      if (!anchorOrigin || event.origin !== anchorOrigin) {
        return;
      }

      // A message from the correct origin signals interactive completion.
      // We do NOT read event.data for amounts, tx ids, or any KYC fields.
      settle("completed");
    };
    window.addEventListener("message", messageListener);

    // 2. Close poll — detects user dismissal.
    closePollTimer = setInterval(() => {
      if (popup && popup.closed) {
        // Popup is closed. If we haven't already completed, it's abandoned.
        settle("abandoned");
      }
    }, CLOSE_POLL_INTERVAL_MS);

    // 3. Timeout.
    timeoutTimer = setTimeout(() => {
      settle("timed-out");
    }, timeoutMs);
  }

  function open(): void {
    if (state !== "idle") return;

    if (!anchorOrigin) {
      // Malformed URL — fall through to blocked/redirect path.
      state = "blocked";
      onSettle("blocked");
      return;
    }

    state = "open";

    // Persist resumable state before opening popup (survives reload mid-session).
    persistSession(storagePrefix, {
      transactionId,
      anchorOrigin,
      openedAt: Date.now(),
      state: "open",
    });

    // `noopener` prevents the popup from accessing window.opener, but SEP-24
    // postMessage still works because the anchor posts to the *opener origin*
    // using targetOrigin, which is a cross-origin message — no opener reference
    // needed. We use `noreferrer` to avoid leaking the page URL.
    popup = window.open(
      interactiveUrl,
      `sep24_session_${transactionId}`,
      "noopener,noreferrer,width=600,height=700"
    );

    if (!popup || popup.closed) {
      // Popup was blocked.
      state = "blocked";
      clearPersistedSession(transactionId, storagePrefix);
      onSettle("blocked");
      return;
    }

    attachListeners();
  }

  function abort(): void {
    settle("abandoned");
    if (popup && !popup.closed) {
      try {
        popup.close();
      } catch {
        // Cross-origin close may throw in some browsers; best-effort.
      }
    }
  }

  return {
    get state() {
      return state;
    },
    open,
    abort,
  };
}

/**
 * Checks if a persisted session for a given transaction id is in a resumable
 * state ("open"). Call this on page load to restore a "check status" UI
 * instead of showing a dead spinner.
 */
export function isSessionResumable(
  transactionId: string,
  prefix = "streampay:sep24:session"
): boolean {
  const persisted = loadPersistedSession(transactionId, prefix);
  return persisted?.state === "open";
}
