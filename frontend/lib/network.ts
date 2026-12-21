/**
 * Network identity: which Stellar network and streaming contract this dApp
 * talks to, and how to tell when the connected wallet points somewhere else.
 *
 * The env reads here mirror the signing path (lib/stellar.ts), so the badge
 * can never claim a network the transactions are not built for. The SDK is
 * deliberately not imported: this module has to load in a server render and in
 * a plain Node test runner, where `@stellar/stellar-sdk` does not resolve as
 * ESM. lib/network.test.ts pins the passphrases against the SDK instead.
 */

export type NetworkLabel = "testnet" | "public" | "unknown";

/** Wallet identifier for network-recovery instructions. */
export type WalletKind = "freighter" | "albedo" | "unknown";

/**
 * The two SDF network passphrases. They are what Freighter reports from
 * `getNetwork()`, and they match `Networks.TESTNET` / `Networks.PUBLIC` in the
 * SDK that signs the transactions.
 */
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const PUBLIC_PASSPHRASE =
  "Public Global Stellar Network ; September 2015";

/** `TESTNET` / `PUBLIC` from `NEXT_PUBLIC_NETWORK`; anything else is testnet. */
export const APP_NETWORK_LABEL: "testnet" | "public" =
  process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? "public" : "testnet";

/** Configured network passphrase corresponding to `APP_NETWORK_LABEL`. */
export const APP_NETWORK_PASSPHRASE =
  APP_NETWORK_LABEL === "public" ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE;

/** Uppercase form shown in the badge chip. */
export const APP_NETWORK_BADGE =
  APP_NETWORK_LABEL === "public" ? "PUBLIC" : "TESTNET";

export const APP_CONTRACT_ID =
  process.env.NEXT_PUBLIC_STREAMING_CONTRACT_ID || "";

/**
 * Maps a short wallet network name (such as Albedo's `"testnet"` / `"public"`)
 * or a raw passphrase into a canonical passphrase string. Unknown labels are
 * preserved verbatim so they surface as `"unknown"` mismatches with the
 * reported identifier shown.
 */
export function passphraseForNetworkLabel(network: string): string {
  const normalized = network.trim().toLowerCase();
  if (normalized === "testnet") return TESTNET_PASSPHRASE;
  if (normalized === "public" || normalized === "mainnet") {
    return PUBLIC_PASSPHRASE;
  }
  return network;
}

/**
 * Maps a wallet-reported passphrase to a network label. Freighter answers with
 * its own network selection, which is independent of this app's env config —
 * a custom/futurenet passphrase lands in `"unknown"` and still counts as a
 * mismatch, because transactions signed for it cannot land here.
 */
export function labelForPassphrase(passphrase: string): NetworkLabel {
  if (passphrase === TESTNET_PASSPHRASE) return "testnet";
  if (passphrase === PUBLIC_PASSPHRASE) return "public";
  return "unknown";
}

/** Human-readable network name for warning text. */
export function networkDisplayName(label: NetworkLabel): string {
  if (label === "testnet") return "Testnet";
  if (label === "public") return "Public Network (mainnet)";
  return "another network";
}

export interface NetworkMismatch {
  appLabel: "testnet" | "public";
  walletLabel: NetworkLabel;
  walletPassphrase: string;
}

/**
 * Compares the wallet's network passphrase with the configured one. Returns
 * `null` when the wallet is on the right network or when Freighter did not
 * answer with a usable passphrase (nothing to compare, so no false alarm).
 */
export function findNetworkMismatch(
  wallet: { networkPassphrase?: string; error?: unknown } | null | undefined,
  appLabel: "testnet" | "public" = APP_NETWORK_LABEL
): NetworkMismatch | null {
  const passphrase = wallet?.networkPassphrase;
  if (!passphrase || wallet?.error) return null;
  const walletLabel = labelForPassphrase(passphrase);
  if (walletLabel === appLabel) return null;
  return { appLabel, walletLabel, walletPassphrase: passphrase };
}

/** Wallet instructions for a mismatch — naming the exact toggle to fix. */
export function mismatchHint(
  mismatch: NetworkMismatch,
  walletId: WalletKind = "freighter"
): string {
  const target = networkDisplayName(mismatch.appLabel);
  let fix: string;
  if (walletId === "albedo") {
    fix = `In the Albedo signing popup, switch the network selector to ${target}, then re-check and approve again.`;
  } else if (walletId === "unknown") {
    fix = `Open your Stellar wallet, switch to ${target} in its network settings, then re-check.`;
  } else {
    fix = `Open the Freighter extension, switch to ${target} in its network picker, then reconnect.`;
  }
  return mismatch.walletLabel === "unknown"
    ? `${fix} The wallet reported an unrecognized network (passphrase "${mismatch.walletPassphrase}").`
    : fix;
}

/**
 * Step-by-step recovery instructions tailored to the active wallet adapter.
 */
export function walletSwitchSteps(
  mismatch: NetworkMismatch,
  walletId: WalletKind = "freighter"
): string[] {
  const target = networkDisplayName(mismatch.appLabel);
  if (walletId === "albedo") {
    return [
      `Keep this page open — your form details are preserved.`,
      `Select "Re-check & retry" to reopen Albedo, or open Albedo settings and choose ${target}.`,
      `Confirm that the Albedo signing popup displays ${target} before approving.`,
    ];
  }
  if (walletId === "unknown") {
    return [
      `Open your Stellar wallet's network selector.`,
      `Switch from ${networkDisplayName(mismatch.walletLabel)} to ${target}.`,
      `Return here and select "Re-check network" (or wait for auto-detection) to continue.`,
    ];
  }
  return [
    `Click the Freighter extension icon in your browser toolbar.`,
    `Open the network dropdown at the top of Freighter and select ${target}.`,
    `Return to this tab — StreamPay will detect the switch automatically, or select "Re-check network".`,
  ];
}

/**
 * Safety reassurance shown in the recovery prompt, especially critical when
 * the app targets Public Network (mainnet) while the wallet is on Testnet.
 */
export function mismatchSafetyNote(mismatch: NetworkMismatch): string {
  if (mismatch.appLabel === "public") {
    return "Nothing was submitted and no real funds moved. Your transaction was paused before signing.";
  }
  return "Nothing was submitted. Your transaction was paused before signing so you can switch networks safely.";
}

/** Error thrown when a signing flow is blocked due to a network mismatch. */
export class WrongNetworkError extends Error {
  readonly code = "WRONG_NETWORK" as const;
  readonly mismatch: NetworkMismatch;
  readonly walletId: WalletKind;

  constructor(
    mismatch: NetworkMismatch,
    walletId: WalletKind = "freighter",
    message?: string
  ) {
    super(
      message ??
        `Wallet is on ${networkDisplayName(mismatch.walletLabel)}, but this app requires ${networkDisplayName(mismatch.appLabel)}. Nothing was submitted.`
    );
    this.name = "WrongNetworkError";
    this.mismatch = mismatch;
    this.walletId = walletId;
  }
}

/**
 * Error thrown when the wallet's active account changed mid-flow (e.g. account
 * + network switched together), preventing signing for a stale account.
 */
export class StaleWalletAccountError extends Error {
  readonly code = "STALE_WALLET_ACCOUNT" as const;
  readonly expectedAddress: string;
  readonly actualAddress: string;

  constructor(expectedAddress: string, actualAddress: string) {
    super(
      `Wallet account changed while preparing to sign. Active account updated; please review and submit again.`
    );
    this.name = "StaleWalletAccountError";
    this.expectedAddress = expectedAddress;
    this.actualAddress = actualAddress;
  }
}

/** `CAAP5FRQ…AB4D` — keeps a 56-char contract id usable on a phone screen. */
export function truncateContractId(
  contractId: string,
  head = 8,
  tail = 4
): string {
  if (!contractId) return "";
  if (contractId.length <= head + tail + 1) return contractId;
  return `${contractId.slice(0, head)}…${contractId.slice(-tail)}`;
}

export function explorerTxUrl(
  txHash: string,
  label: "testnet" | "public" = APP_NETWORK_LABEL
): string {
  if (!txHash) return "";
  return `https://stellar.expert/explorer/${label}/tx/${txHash}`;
}

export function explorerContractUrl(
  contractId = APP_CONTRACT_ID,
  label: "testnet" | "public" = APP_NETWORK_LABEL
): string {
  if (!contractId) return "";
  return `https://stellar.expert/explorer/${label}/contract/${contractId}`;
}

/** Result of reading the wallet's network, for the badge to render. */
export type NetworkCheck =
  | { state: "match" }
  | { state: "mismatch"; mismatch: NetworkMismatch }
  | { state: "unavailable" };

/** What the badge renders: the current mismatch (if any) and its dismissal. */
export interface NetworkWarningState {
  warning: NetworkMismatch | null;
  dismissed: boolean;
}

export interface NetworkWarningStore {
  /**
   * Stable object identity between reports/dismissals, so it can be fed
   * straight to `useSyncExternalStore`.
   */
  getState: () => NetworkWarningState;
  /** Publishes a fresh check; a new mismatch is always shown again. */
  report: (check: NetworkCheck) => void;
  dismiss: () => void;
  subscribe: (listener: () => void) => () => void;
}

export function createNetworkWarningStore(): NetworkWarningStore {
  let snapshot: NetworkWarningState = { warning: null, dismissed: false };
  const listeners = new Set<() => void>();

  function set(next: NetworkWarningState): void {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  return {
    getState: () => snapshot,
    report(check) {
      set({ warning: check.state === "mismatch" ? check.mismatch : null, dismissed: false });
    },
    dismiss() {
      set({ ...snapshot, dismissed: true });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const defaultNetworkWarningStore = createNetworkWarningStore();

export interface WalletNetworkAnswer {
  networkPassphrase?: string;
  error?: unknown;
}

/**
 * Asks Freighter which network it is on and publishes the verdict to the
 * store the badge renders from. Call this after a successful connect so the
 * user learns about a wrong network before their first signing error.
 *
 * `fetchNetwork` is injectable so the comparison can be tested without the
 * extension present.
 */
export async function checkWalletNetwork(
  store: NetworkWarningStore = defaultNetworkWarningStore,
  fetchNetwork: () => Promise<WalletNetworkAnswer> = async () => {
    const { getNetwork } = await import("@stellar/freighter-api");
    return getNetwork();
  },
  appLabel: "testnet" | "public" = APP_NETWORK_LABEL
): Promise<NetworkCheck> {
  let answer: WalletNetworkAnswer;
  try {
    answer = await fetchNetwork();
  } catch {
    answer = { error: true };
  }
  const mismatch = findNetworkMismatch(answer, appLabel);
  const check: NetworkCheck = mismatch
    ? { state: "mismatch", mismatch }
    : answer.error || !answer.networkPassphrase
      ? { state: "unavailable" }
      : { state: "match" };
  store.report(check);
  return check;
}

export interface PreSignGuardOptions {
  /** Reads the wallet's current network passphrase. */
  fetchNetwork: () => Promise<WalletNetworkAnswer>;
  /** Optional probe for the wallet's currently active Stellar address. */
  fetchAddress?: () => Promise<string | null>;
  /** Address the transaction was built for; used to detect stale-account switches. */
  expectedAddress?: string | null;
  /** Target app network (defaults to `APP_NETWORK_LABEL`). */
  appLabel?: "testnet" | "public";
  /** Warning store to keep in sync with the live verdict. */
  warningStore?: NetworkWarningStore;
}

export type PreSignGuardResult =
  | { outcome: "allow"; check: Extract<NetworkCheck, { state: "match" | "unavailable" }> }
  | { outcome: "block"; mismatch: NetworkMismatch }
  | {
      outcome: "account-changed";
      expectedAddress: string;
      actualAddress: string;
      mismatch: NetworkMismatch | null;
    };

/**
 * Evaluates whether a signing attempt may proceed.
 *
 * Key invariants:
 * - Always queries the wallet live: dismissing the badge warning NEVER
 *   disables the pre-sign guard.
 * - A wallet that does not answer (`unavailable`) does NOT produce a false
 *   block; signing proceeds so the wallet surfaces its own error clearly.
 * - If the wallet switched accounts (alone or together with network), returns
 *   `"account-changed"` so callers update address state and never sign for a
 *   stale account.
 */
export async function evaluatePreSignGuard(
  options: PreSignGuardOptions
): Promise<PreSignGuardResult> {
  const {
    fetchNetwork,
    fetchAddress,
    expectedAddress,
    appLabel = APP_NETWORK_LABEL,
    warningStore,
  } = options;

  let answer: WalletNetworkAnswer;
  try {
    answer = await fetchNetwork();
  } catch {
    answer = { error: true };
  }

  const mismatch = findNetworkMismatch(answer, appLabel);
  const check: NetworkCheck = mismatch
    ? { state: "mismatch", mismatch }
    : answer.error || !answer.networkPassphrase
      ? { state: "unavailable" }
      : { state: "match" };

  if (warningStore) {
    // Only un-dismiss if a brand new mismatch was found or clear on match;
    // when unavailable, preserve existing badge state.
    if (check.state !== "unavailable") {
      warningStore.report(check);
    }
  }

  if (fetchAddress && expectedAddress) {
    let actualAddress: string | null = null;
    try {
      actualAddress = await fetchAddress();
    } catch {
      actualAddress = null;
    }
    if (actualAddress && actualAddress !== expectedAddress) {
      return {
        outcome: "account-changed",
        expectedAddress,
        actualAddress,
        mismatch,
      };
    }
  }

  if (check.state === "mismatch") {
    return { outcome: "block", mismatch: check.mismatch };
  }

  return { outcome: "allow", check };
}

export type NetworkRecoveryStatus = "idle" | "blocked" | "checking" | "recovered";

export interface NetworkRecoveryState {
  status: NetworkRecoveryStatus;
  mismatch: NetworkMismatch | null;
  walletId: WalletKind;
  walletName: string;
  /** Optional error text when a manual re-check could not reach the wallet. */
  checkError: string | null;
  /** Timestamp (ms) of the last completed check. */
  lastCheckedAt: number | null;
}

export type RecoveryResolution =
  | { outcome: "recovered"; networkPassphrase: string }
  | { outcome: "account-changed"; expectedAddress: string; actualAddress: string }
  | { outcome: "cancelled"; mismatch: NetworkMismatch; walletId: WalletKind };

export interface BeginRecoveryParams {
  mismatch: NetworkMismatch;
  walletId: WalletKind;
  walletName?: string;
}

export interface NetworkRecoveryStore {
  getState: () => NetworkRecoveryState;
  subscribe: (listener: () => void) => () => void;
  /**
   * Opens (or deduplicates) a recovery session for the given mismatch and
   * returns a promise that resolves once the wallet switches to the right
   * network, switches accounts, or the user cancels.
   */
  beginRecovery: (params: BeginRecoveryParams) => Promise<RecoveryResolution>;
  /**
   * Re-checks the wallet via `guard` and updates the recovery state machine.
   * Out-of-order responses from rapid toggling are ignored via monotonic
   * sequence numbers.
   */
  recheck: (
    guard: () => Promise<PreSignGuardResult>,
    options?: { silent?: boolean; now?: () => number }
  ) => Promise<PreSignGuardResult | null>;
  /** Cancels the active recovery session and notifies all waiters. */
  cancel: () => void;
  /** Resets the store to idle (e.g. on wallet disconnect). */
  reset: () => void;
}

const IDLE_RECOVERY_STATE: NetworkRecoveryState = {
  status: "idle",
  mismatch: null,
  walletId: "freighter",
  walletName: "Freighter",
  checkError: null,
  lastCheckedAt: null,
};

function defaultWalletNameFor(walletId: WalletKind): string {
  if (walletId === "albedo") return "Albedo";
  if (walletId === "freighter") return "Freighter";
  return "Wallet";
}

function sameMismatch(a: NetworkMismatch | null, b: NetworkMismatch | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.appLabel === b.appLabel &&
    a.walletLabel === b.walletLabel &&
    a.walletPassphrase === b.walletPassphrase
  );
}

/**
 * State machine for wrong-network recovery prompts.
 *
 * Guarantees:
 * - Stable snapshot identity between state transitions (`useSyncExternalStore`).
 * - Rapid network toggling or concurrent signing calls never spawn duplicate
 *   prompts or oscillate on stale async responses.
 */
export function createNetworkRecoveryStore(): NetworkRecoveryStore {
  let snapshot: NetworkRecoveryState = IDLE_RECOVERY_STATE;
  const listeners = new Set<() => void>();
  let waiters: Array<(resolution: RecoveryResolution) => void> = [];
  let seq = 0;

  function emit(next: NetworkRecoveryState): void {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function resolveAll(resolution: RecoveryResolution): void {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve(resolution);
  }

  return {
    getState: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    beginRecovery({ mismatch, walletId, walletName }) {
      const resolvedName = walletName ?? defaultWalletNameFor(walletId);
      const alreadySame =
        (snapshot.status === "blocked" || snapshot.status === "checking") &&
        snapshot.walletId === walletId &&
        sameMismatch(snapshot.mismatch, mismatch);

      if (!alreadySame) {
        seq += 1;
        emit({
          status: "blocked",
          mismatch,
          walletId,
          walletName: resolvedName,
          checkError: null,
          lastCheckedAt: null,
        });
      }

      return new Promise<RecoveryResolution>((resolve) => {
        waiters.push(resolve);
      });
    },
    async recheck(guard, options = {}) {
      if (snapshot.status === "idle" || snapshot.status === "recovered") {
        return null;
      }
      const mySeq = ++seq;
      const now = options.now ?? Date.now;
      const prev = snapshot;

      if (!options.silent && prev.status !== "checking") {
        emit({ ...prev, status: "checking", checkError: null });
      }

      let result: PreSignGuardResult;
      try {
        result = await guard();
      } catch (err) {
        if (mySeq !== seq) return null;
        emit({
          ...snapshot,
          status: "blocked",
          checkError: err instanceof Error ? err.message : String(err),
          lastCheckedAt: now(),
        });
        return null;
      }

      // Discard stale out-of-order probe results (rapid network toggling).
      if (mySeq !== seq) return null;

      if (result.outcome === "account-changed") {
        emit(IDLE_RECOVERY_STATE);
        resolveAll({
          outcome: "account-changed",
          expectedAddress: result.expectedAddress,
          actualAddress: result.actualAddress,
        });
        return result;
      }

      if (result.outcome === "block") {
        const unchanged =
          snapshot.status === "blocked" &&
          sameMismatch(snapshot.mismatch, result.mismatch) &&
          snapshot.checkError === null;
        if (!unchanged || !options.silent) {
          emit({
            ...snapshot,
            status: "blocked",
            mismatch: result.mismatch,
            checkError: null,
            lastCheckedAt: now(),
          });
        }
        return result;
      }

      // `outcome === "allow"` (either `"match"` or `"unavailable"`):
      // For `"unavailable"` on a manual re-check we still allow signing so the
      // wallet surfaces its own error cleanly instead of trapping the user.
      const targetPassphrase =
        snapshot.mismatch?.appLabel === "public"
          ? PUBLIC_PASSPHRASE
          : TESTNET_PASSPHRASE;
      emit(IDLE_RECOVERY_STATE);
      resolveAll({
        outcome: "recovered",
        networkPassphrase: targetPassphrase,
      });
      return result;
    },
    cancel() {
      seq += 1;
      const currentMismatch = snapshot.mismatch;
      const currentWalletId = snapshot.walletId;
      emit(IDLE_RECOVERY_STATE);
      if (currentMismatch) {
        resolveAll({
          outcome: "cancelled",
          mismatch: currentMismatch,
          walletId: currentWalletId,
        });
      }
    },
    reset() {
      seq += 1;
      const currentMismatch = snapshot.mismatch;
      const currentWalletId = snapshot.walletId;
      emit(IDLE_RECOVERY_STATE);
      if (currentMismatch) {
        resolveAll({
          outcome: "cancelled",
          mismatch: currentMismatch,
          walletId: currentWalletId,
        });
      }
    },
  };
}

export const defaultNetworkRecoveryStore = createNetworkRecoveryStore();
