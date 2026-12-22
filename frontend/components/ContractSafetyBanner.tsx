"use client";

/**
 * Pending-upgrade / paused banner (issue #1015).
 *
 * Reads live chain state (`pending_upgrade`, `is_frozen`, `frozen_until`
 * on the core contract) via simulation — never a hardcoded flag — and
 * renders nothing when the contract is live with no upgrade pending.
 * The fetch is injectable so tests drive every state without a network.
 */

import { useEffect, useState } from "react";
import {
  EMPTY_CONTRACT_SAFETY_STATE,
  hasSafetyBanner,
  safetyBannerLines,
  type ContractSafetyState,
} from "@/lib/contract-safety";
import { fetchContractSafetyState } from "@/lib/stellar";

export default function ContractSafetyBanner({
  fetchState = fetchContractSafetyState,
  nowSeconds = () => Math.floor(Date.now() / 1000),
}: {
  fetchState?: () => Promise<ContractSafetyState>;
  nowSeconds?: () => number;
}) {
  const [state, setState] = useState<ContractSafetyState>(
    EMPTY_CONTRACT_SAFETY_STATE
  );

  useEffect(() => {
    let cancelled = false;
    fetchState()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch(() => {
        // A failed read must not fabricate a banner; stay silent.
      });
    return () => {
      cancelled = true;
    };
  }, [fetchState]);

  if (!hasSafetyBanner(state)) return null;
  const lines = safetyBannerLines(state, nowSeconds());
  return (
    <div role="alert" data-testid="contract-safety-banner">
      {lines.map((line) => (
        <p key={line.kind}>
          <strong>{line.headline}:</strong> {line.detail}
        </p>
      ))}
    </div>
  );
}
