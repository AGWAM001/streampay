"use client";

/**
 * React binding for the screening hook (#804). Session-only state: results
 * are kept in component state, never persisted to storage. When the address
 * changes while a screening is in flight, the stale result is discarded
 * (request-sequence guard), so the gate only ever reflects the current
 * counterparty.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  createProxyScreeningProvider,
  resolveScreeningConfig,
  runScreening,
  screeningConfigFromEnv,
  screeningGateDecision,
  type ResolvedScreeningConfig,
  type ScreeningContext,
  type ScreeningGateDecision,
  type ScreeningGateState,
  type ScreeningHookConfig,
  type ScreeningProvider,
} from "./screening-hook";

export interface UseScreeningGate {
  config: ResolvedScreeningConfig;
  state: ScreeningGateState;
  decision: ScreeningGateDecision;
}

export function useScreeningGate(input: {
  /** Counterparty address; screening runs when it is a valid G…/C… address. */
  address: string;
  context: ScreeningContext;
  /** Smallest-units decimal string; only sent if operator enabled it. */
  amount?: string;
  /** Injectable for tests / custom providers; defaults to env config. */
  config?: ScreeningHookConfig;
  provider?: ScreeningProvider;
}): UseScreeningGate {
  const config = useMemo(
    () =>
      input.config
        ? resolveScreeningConfig(input.config)
        : screeningConfigFromEnv(),
    // Config is deployment-static; re-resolving per render would refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const provider = useMemo(
    () => input.provider ?? createProxyScreeningProvider(config.proxyUrl),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config.proxyUrl]
  );
  const [asyncState, setAsyncState] = useState<ScreeningGateState>({
    kind: "idle",
  });
  const requestSeq = useRef(0);
  const address = input.address.trim();
  const amount = config.includeAmount ? input.amount : undefined;

  const addressValid = /^[GC][A-Z2-7]{55}$/.test(address);
  useEffect(() => {
    if (!config.enabled || !addressValid) {
      // Disabled, or no (valid) counterparty yet: no call, gate open. Form
      // validation owns address-format errors; screening invents none.
      requestSeq.current += 1;
      return;
    }
    const seq = ++requestSeq.current;
    runScreening(config, provider, { address, context: input.context, amount })
      .then((result) => {
        if (requestSeq.current !== seq) return; // stale: address changed
        setAsyncState({ kind: "result", address, result });
      })
      .catch((error: unknown) => {
        if (requestSeq.current !== seq) return; // stale: address changed
        setAsyncState({
          kind: "error",
          address,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, amount, config.enabled, provider]);

  // Disabled/idle/pending are derived; only settled outcomes are state.
  const state: ScreeningGateState = !config.enabled
    ? { kind: "disabled" }
    : !addressValid
      ? { kind: "idle" }
      : asyncState.kind === "result" || asyncState.kind === "error"
        ? asyncState.address === address
          ? asyncState
          : { kind: "pending", address }
        : { kind: "pending", address };
  return {
    config,
    state,
    decision: screeningGateDecision(state, config.failMode),
  };
}
