"use client";

/**
 * WalletContext — global per-wallet connection state.
 *
 * This module provides:
 *  - `WalletProvider`: wraps the app, holds one active `WalletAdapter`
 *    instance plus the derived { address, network } once connected.
 *  - `useWallet`: hook for consuming the connection state and actions.
 *
 * State machine:
 *   idle ──connect(id)──► connecting ──ok──► connected
 *                                    └─err─► idle  (toast shown)
 *   connected ──disconnect()──► idle
 *
 * The `adapter` ref is kept separately from React state so that calling
 * adapter methods during a render cycle is always safe (no stale closure
 * on a previous instance).
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { WalletAdapter, WalletId } from "./wallet-adapter";
import { createAdapter } from "./adapters/index";
import {
  APP_NETWORK_LABEL,
  APP_NETWORK_PASSPHRASE,
  defaultNetworkRecoveryStore,
  defaultNetworkWarningStore,
  evaluatePreSignGuard,
  StaleWalletAccountError,
  WrongNetworkError,
  type PreSignGuardResult,
} from "./network";
import NetworkRecoveryPrompt from "@/components/NetworkRecoveryPrompt";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ConnectionState = "idle" | "connecting" | "connected";

export interface WalletState {
  /** Which wallet the user picked — null when idle. */
  walletId: WalletId | null;
  /** Human-readable wallet name for display. */
  walletName: string | null;
  /** Stellar G… public key once connected. */
  address: string | null;
  /** The active network passphrase. */
  network: string | null;
  /** Current phase of the connection lifecycle. */
  connectionState: ConnectionState;
  /** Error from the last failed connect attempt. */
  lastError: string | null;
}

export interface WalletActions {
  /**
   * Instantiates and connects the adapter for the given wallet id.
   * Updates state reactively; throws are caught and surfaced via `lastError`.
   */
  connect(id: WalletId): Promise<void>;
  /** Tears down the current session and resets to idle. */
  disconnect(): void;
  /**
   * Signs a transaction XDR using the active adapter.
   * Throws if no wallet is connected.
   */
  signTransaction(txXdr: string): Promise<string>;
}

type WalletContextValue = WalletState & WalletActions;

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const WalletContext = createContext<WalletContextValue | null>(null);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const adapterRef = useRef<WalletAdapter | null>(null);

  const [state, setState] = useState<WalletState>({
    walletId: null,
    walletName: null,
    address: null,
    network: null,
    connectionState: "idle",
    lastError: null,
  });

  const connect = useCallback(async (id: WalletId) => {
    setState((s) => ({ ...s, connectionState: "connecting", lastError: null }));
    try {
      const adapter = await createAdapter(id);
      const { address, network } = await adapter.connect();
      adapterRef.current = adapter;
      const nextState: WalletState = {
        walletId: id,
        walletName: adapter.name,
        address,
        network,
        connectionState: "connected",
        lastError: null,
      };
      stateRef.current = nextState;
      setState(nextState);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      adapterRef.current = null;
      setState((s) => ({
        ...s,
        connectionState: "idle",
        lastError: msg,
      }));
      throw err; // re-throw so callers can show toasts
    }
  }, []);

  const disconnect = useCallback(() => {
    defaultNetworkRecoveryStore.reset();
    adapterRef.current?.disconnect();
    adapterRef.current = null;
    setState({
      walletId: null,
      walletName: null,
      address: null,
      network: null,
      connectionState: "idle",
      lastError: null,
    });
  }, []);

  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const probeActiveWallet = useCallback(async (): Promise<PreSignGuardResult> => {
    const adapter = adapterRef.current;
    const current = stateRef.current;
    if (!adapter) {
      return { outcome: "allow", check: { state: "unavailable" } };
    }
    // Albedo has no silent background network query; when the user clicks
    // "Re-check & retry", clear the cached mismatch so the next popup signing
    // attempt can verify the user's new network selection.
    if (adapter.id === "albedo") {
      adapter.clearNetworkMismatch?.();
    }
    return evaluatePreSignGuard({
      fetchNetwork: () =>
        adapter.getNetwork
          ? adapter.getNetwork()
          : Promise.resolve({ networkPassphrase: current.network ?? undefined }),
      fetchAddress: adapter.getAddress ? () => adapter.getAddress!() : undefined,
      expectedAddress: current.address,
      appLabel: APP_NETWORK_LABEL,
      warningStore: defaultNetworkWarningStore,
    });
  }, []);

  const signTransaction = useCallback(
    async (txXdr: string): Promise<string> => {
      const adapter = adapterRef.current;
      const current = stateRef.current;
      if (!adapter || !current.network) {
        throw new Error("No wallet connected. Please connect a wallet first.");
      }

      // 1. Pre-sign guard: evaluates live wallet network & address even if
      //    the top NetworkBadge warning banner was dismissed.
      const guard = await evaluatePreSignGuard({
        fetchNetwork: () =>
          adapter.getNetwork
            ? adapter.getNetwork()
            : Promise.resolve({ networkPassphrase: current.network ?? undefined }),
        fetchAddress: adapter.getAddress ? () => adapter.getAddress!() : undefined,
        expectedAddress: current.address,
        appLabel: APP_NETWORK_LABEL,
        warningStore: defaultNetworkWarningStore,
      });

      if (guard.outcome === "account-changed") {
        setState((s) => ({
          ...s,
          address: guard.actualAddress,
        }));
        throw new StaleWalletAccountError(
          guard.expectedAddress,
          guard.actualAddress
        );
      }

      let activeNetwork = APP_NETWORK_PASSPHRASE;

      if (guard.outcome === "block") {
        const resolution = await defaultNetworkRecoveryStore.beginRecovery({
          mismatch: guard.mismatch,
          walletId: adapter.id,
          walletName: adapter.name,
        });
        if (resolution.outcome === "cancelled") {
          throw new WrongNetworkError(resolution.mismatch, resolution.walletId);
        }
        if (resolution.outcome === "account-changed") {
          setState((s) => ({
            ...s,
            address: resolution.actualAddress,
          }));
          throw new StaleWalletAccountError(
            resolution.expectedAddress,
            resolution.actualAddress
          );
        }
        activeNetwork = resolution.networkPassphrase;
        setState((s) => ({ ...s, network: activeNetwork }));
      }

      // 2. Sign with the active adapter; if an intent-based wallet (Albedo)
      //    reports a wrong network in its response, enter the same recovery
      //    flow so the user can switch and retry without losing form state.
      for (;;) {
        try {
          return await adapter.signTransaction(txXdr, activeNetwork);
        } catch (err) {
          if (err instanceof WrongNetworkError) {
            const resolution = await defaultNetworkRecoveryStore.beginRecovery({
              mismatch: err.mismatch,
              walletId: err.walletId,
              walletName: adapter.name,
            });
            if (resolution.outcome === "cancelled") {
              throw err;
            }
            if (resolution.outcome === "account-changed") {
              setState((s) => ({
                ...s,
                address: resolution.actualAddress,
              }));
              throw new StaleWalletAccountError(
                resolution.expectedAddress,
                resolution.actualAddress
              );
            }
            activeNetwork = resolution.networkPassphrase;
            setState((s) => ({ ...s, network: activeNetwork }));
            continue;
          }
          throw err;
        }
      }
    },
    []
  );

  return (
    <WalletContext.Provider
      value={{ ...state, connect, disconnect, signTransaction }}
    >
      {children}
      <NetworkRecoveryPrompt
        store={defaultNetworkRecoveryStore}
        onProbe={probeActiveWallet}
        supportsPolling={state.walletId !== "albedo"}
      />
    </WalletContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/**
 * Returns the current wallet state and actions.
 * Must be called inside a `<WalletProvider>`.
 */
export function useWallet(): WalletContextValue {
  const ctx = useContext(WalletContext);
  if (!ctx) {
    throw new Error("useWallet must be used inside <WalletProvider>");
  }
  return ctx;
}

/**
 * Returns the current wallet context when inside a `<WalletProvider>`, or `null`
 * when rendered standalone (e.g., Storybook or isolated component tests).
 */
export function useOptionalWallet(): WalletContextValue | null {
  return useContext(WalletContext);
}
