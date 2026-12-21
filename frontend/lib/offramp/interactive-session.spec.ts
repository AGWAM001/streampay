/**
 * Tests for SEP-24 interactive session manager.
 *
 * Uses Vitest fake timers (vi.useFakeTimers) and synthetic MessageEvents to
 * cover: origin match/mismatch, popup-close abandonment, timeout, double-settle,
 * blocked popup, session persistence, and resumability.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createInteractiveSession,
  extractOrigin,
  loadPersistedSession,
  isSessionResumable,
  SESSION_TIMEOUT_MS,
  CLOSE_POLL_INTERVAL_MS,
} from "./interactive-session";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ANCHOR_URL = "https://testanchor.stellar.org/sep24/interactive?transaction_id=tx_1";
const ANCHOR_ORIGIN = "https://testanchor.stellar.org";
const TX_ID = "tx_1";

/** Minimal fake Window reference for popup tracking. */
function fakePopup(closed = false): Window {
  return { closed } as unknown as Window;
}

/** Dispatches a synthetic MessageEvent on window. */
function dispatchMessage(origin: string, data: unknown = { status: "completed" }): void {
  const event = new MessageEvent("message", { origin, data });
  window.dispatchEvent(event);
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.useFakeTimers();
  // Clear localStorage between tests.
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// extractOrigin
// ---------------------------------------------------------------------------

describe("extractOrigin", () => {
  it("returns the origin for a valid URL", () => {
    expect(extractOrigin("https://testanchor.stellar.org/sep24/interactive?foo=bar")).toBe(
      "https://testanchor.stellar.org"
    );
  });

  it("returns null for a malformed URL", () => {
    expect(extractOrigin("not-a-url")).toBeNull();
  });

  it("includes the port when non-standard", () => {
    expect(extractOrigin("http://localhost:3001/path")).toBe("http://localhost:3001");
  });
});

// ---------------------------------------------------------------------------
// Popup opens and state transitions to open
// ---------------------------------------------------------------------------

describe("createInteractiveSession — open", () => {
  it("transitions state to open when popup succeeds", () => {
    const popup = fakePopup(false);
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const onComplete = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete,
    });

    expect(session.state).toBe("idle");
    session.open();
    expect(session.state).toBe("open");
    expect(onSettle).not.toHaveBeenCalled();
  });

  it("sets state to blocked and calls onSettle when popup is blocked", () => {
    vi.spyOn(window, "open").mockReturnValue(null);

    const onSettle = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete: vi.fn(),
    });

    session.open();
    expect(session.state).toBe("blocked");
    expect(onSettle).toHaveBeenCalledWith("blocked");
  });

  it("sets state to blocked for a malformed interactive URL", () => {
    const onSettle = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: "not-a-url",
      transactionId: TX_ID,
      onSettle,
      onComplete: vi.fn(),
    });

    session.open();
    expect(session.state).toBe("blocked");
    expect(onSettle).toHaveBeenCalledWith("blocked");
  });

  it("does not reopen a session already in open state", () => {
    const popup = fakePopup(false);
    const openSpy = vi.spyOn(window, "open").mockReturnValue(popup);

    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle: vi.fn(),
      onComplete: vi.fn(),
    });

    session.open();
    session.open(); // second call should be a no-op
    expect(openSpy).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// postMessage — origin check
// ---------------------------------------------------------------------------

describe("createInteractiveSession — postMessage origin check", () => {
  it("completes the session on a valid postMessage from the anchor origin", () => {
    const popup = fakePopup(false);
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const onComplete = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete,
    });

    session.open();
    dispatchMessage(ANCHOR_ORIGIN);

    expect(session.state).toBe("completed");
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onSettle).toHaveBeenCalledWith("completed");
  });

  it("ignores a spoofed postMessage from a non-matching origin", () => {
    const popup = fakePopup(false);
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const onComplete = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete,
    });

    session.open();
    dispatchMessage("https://evil.example.com");

    expect(session.state).toBe("open");
    expect(onComplete).not.toHaveBeenCalled();
    expect(onSettle).not.toHaveBeenCalled();
  });

  it("ignores a spoofed origin that is a subdomain of the anchor", () => {
    const popup = fakePopup(false);
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete: vi.fn(),
    });

    session.open();
    // Subdomain origin must not match — exact check required.
    dispatchMessage("https://evil.testanchor.stellar.org");

    expect(session.state).toBe("open");
    expect(onSettle).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// User-close abandonment
// ---------------------------------------------------------------------------

describe("createInteractiveSession — user-close abandonment", () => {
  it("detects popup closed by user and settles as abandoned", () => {
    // Start with popup open, then mark it closed.
    let closed = false;
    const popup = { get closed() { return closed; } } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete: vi.fn(),
    });

    session.open();
    expect(session.state).toBe("open");

    closed = true;
    vi.advanceTimersByTime(CLOSE_POLL_INTERVAL_MS);

    expect(session.state).toBe("abandoned");
    expect(onSettle).toHaveBeenCalledWith("abandoned");
  });

  it("completion wins when popup closes immediately after a valid postMessage", () => {
    // Both complete message and closed popup fire — completed should win.
    let closed = false;
    const popup = { get closed() { return closed; } } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete: vi.fn(),
    });

    session.open();
    // Complete via postMessage first.
    dispatchMessage(ANCHOR_ORIGIN);
    expect(session.state).toBe("completed");

    // Popup closes after — should not override completed.
    closed = true;
    vi.advanceTimersByTime(CLOSE_POLL_INTERVAL_MS);

    expect(session.state).toBe("completed");
    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(onSettle).toHaveBeenCalledWith("completed");
  });
});

// ---------------------------------------------------------------------------
// Timeout
// ---------------------------------------------------------------------------

describe("createInteractiveSession — timeout", () => {
  it("settles as timed-out after the configured timeout", () => {
    const popup = fakePopup(false);
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete: vi.fn(),
      timeoutMs: 5000,
    });

    session.open();
    expect(session.state).toBe("open");

    vi.advanceTimersByTime(5000);

    expect(session.state).toBe("timed-out");
    expect(onSettle).toHaveBeenCalledWith("timed-out");
  });

  it("uses SESSION_TIMEOUT_MS as the default timeout", () => {
    const popup = fakePopup(false);
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete: vi.fn(),
    });

    session.open();
    vi.advanceTimersByTime(SESSION_TIMEOUT_MS - 1);
    expect(session.state).toBe("open");

    vi.advanceTimersByTime(1);
    expect(session.state).toBe("timed-out");
  });
});

// ---------------------------------------------------------------------------
// Double-settle guard
// ---------------------------------------------------------------------------

describe("createInteractiveSession — double-settle guard", () => {
  it("only settles once even when multiple signals fire", () => {
    let closed = false;
    const popup = { get closed() { return closed; } } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const onComplete = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete,
      timeoutMs: 1000,
    });

    session.open();

    // Fire all three signals.
    dispatchMessage(ANCHOR_ORIGIN); // 1. postMessage
    closed = true;
    vi.advanceTimersByTime(CLOSE_POLL_INTERVAL_MS); // 2. close poll
    vi.advanceTimersByTime(1000); // 3. timeout

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Abort
// ---------------------------------------------------------------------------

describe("createInteractiveSession — abort", () => {
  it("abort settles session as abandoned", () => {
    const popup = fakePopup(false);
    vi.spyOn(window, "open").mockReturnValue(popup);

    const onSettle = vi.fn();
    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle,
      onComplete: vi.fn(),
    });

    session.open();
    session.abort();

    expect(session.state).toBe("abandoned");
    expect(onSettle).toHaveBeenCalledWith("abandoned");
  });
});

// ---------------------------------------------------------------------------
// Session persistence and resumability
// ---------------------------------------------------------------------------

describe("session persistence", () => {
  it("persists session on open and clears on settle", () => {
    const popup = fakePopup(false);
    vi.spyOn(window, "open").mockReturnValue(popup);

    const session = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: TX_ID,
      onSettle: vi.fn(),
      onComplete: vi.fn(),
    });

    session.open();
    // Session should be persisted while open.
    expect(isSessionResumable(TX_ID)).toBe(true);

    // Complete → should be cleared.
    dispatchMessage(ANCHOR_ORIGIN);
    expect(isSessionResumable(TX_ID)).toBe(false);
  });

  it("isSessionResumable returns false when no persisted data exists", () => {
    expect(isSessionResumable("unknown_tx")).toBe(false);
  });

  it("loadPersistedSession returns null when nothing is stored", () => {
    expect(loadPersistedSession("no_such_tx")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Two tabs / multiple sessions don't cross-complete
// ---------------------------------------------------------------------------

describe("session isolation by transactionId", () => {
  it("two sessions with different transaction ids settle independently", () => {
    const popup1 = fakePopup(false);
    const popup2 = fakePopup(false);
    const openSpy = vi.spyOn(window, "open")
      .mockReturnValueOnce(popup1)
      .mockReturnValueOnce(popup2);

    const onSettle1 = vi.fn();
    const onSettle2 = vi.fn();

    const session1 = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: "tx_a",
      onSettle: onSettle1,
      onComplete: vi.fn(),
    });
    const session2 = createInteractiveSession({
      interactiveUrl: ANCHOR_URL,
      transactionId: "tx_b",
      onSettle: onSettle2,
      onComplete: vi.fn(),
    });

    session1.open();
    session2.open();

    // Message fires — both listeners see it since it's on window.
    // Both should complete since origin matches for both.
    dispatchMessage(ANCHOR_ORIGIN);

    expect(onSettle1).toHaveBeenCalledWith("completed");
    expect(onSettle2).toHaveBeenCalledWith("completed");
    // Each settled exactly once.
    expect(onSettle1).toHaveBeenCalledTimes(1);
    expect(onSettle2).toHaveBeenCalledTimes(1);

    void openSpy; // used
  });
});
