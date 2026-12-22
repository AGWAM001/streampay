"use client";

import { useMemo, useState } from "react";
import AnchorPayoutPanel from "./AnchorPayoutPanel";
import Sep7SharePanel from "./Sep7SharePanel";
import { buildClaimLinks, type ClaimStreamState } from "@/lib/sep7";
import { formatAmount } from "@/lib/format";
import { APP_CONTRACT_ID, APP_NETWORK_LABEL } from "@/lib/network";
import type { StreamView } from "@/lib/stream-types";
import type { AssetMeta } from "@/lib/stellar";

/**
 * Stream-page wiring for #1013 (SEP-31/38 anchor payout) and #1014
 * (SEP-7 claim link). Both panels are honest when unconfigured: the
 * anchor panel shows unavailable without NEXT_PUBLIC_ANCHOR_HOME_DOMAIN,
 * and no claim link is generated without a contract id / asset meta.
 * Neither panel signs anything.
 */
export default function StreamSepPanels({
  stream,
  available,
  assetMeta,
  sourceIsNativeXlm,
  isRecipient,
}: {
  stream: StreamView;
  available: bigint | null;
  assetMeta: AssetMeta | null;
  sourceIsNativeXlm: boolean;
  isRecipient: boolean;
}) {
  const [generation, setGeneration] = useState(0);
  const network = APP_NETWORK_LABEL === "public" ? "public" : "testnet";

  const liveState: ClaimStreamState | null = useMemo(() => {
    if (!APP_CONTRACT_ID || !assetMeta || available === null) return null;
    return {
      contractId: APP_CONTRACT_ID,
      streamId: stream.id,
      claimableRaw: available.toString(),
      asset: {
        code: assetMeta.code,
        decimals: assetMeta.decimals,
        ...(sourceIsNativeXlm ? {} : { contractId: stream.token }),
      },
      recipient: stream.recipient,
      sender: stream.sender,
      status:
        stream.status === "Active"
          ? "active"
          : stream.status === "Cancelled"
            ? "cancelled"
            : "completed",
      network,
    };
  }, [assetMeta, available, network, sourceIsNativeXlm, stream]);

  const links = useMemo(() => {
    void generation;
    if (!liveState || typeof window === "undefined") return null;
    try {
      return buildClaimLinks(liveState, { origin: window.location.origin });
    } catch {
      return null;
    }
    // Regenerate only on explicit request, not on every accrual tick:
    // the snapshot is meant to go stale visibly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generation]);

  const anchorDomain = process.env.NEXT_PUBLIC_ANCHOR_HOME_DOMAIN || undefined;
  const buyAsset = process.env.NEXT_PUBLIC_ANCHOR_BUY_ASSET || "iso4217:USD";

  return (
    <>
      {links && liveState ? (
        <section className="card">
          <Sep7SharePanel
            links={links}
            liveState={liveState}
            onRegenerate={() => setGeneration((g) => g + 1)}
          />
        </section>
      ) : null}
      {isRecipient && assetMeta && available !== null && available > 0n ? (
        <section className="card">
          <AnchorPayoutPanel
            anchorDomain={anchorDomain}
            recipientLabel={stream.recipient}
            assetCode={assetMeta.code}
            sellAsset={
              sourceIsNativeXlm
                ? `stellar:${assetMeta.code}`
                : `stellar:${assetMeta.code}:${stream.token}`
            }
            buyAsset={buyAsset}
            amount={formatAmount(available, assetMeta.decimals)}
            network={network}
          />
        </section>
      ) : null}
    </>
  );
}
