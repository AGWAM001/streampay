import type { Metadata } from "next";
import PublicStreamView from "@/components/PublicStreamView";
import { APP_CONTRACT_ID, APP_NETWORK_LABEL } from "@/lib/network";
import { readPublicStream } from "@/lib/stellar-read";
import {
  buildPublicStreamMetadata,
  checkPublicShareTarget,
  decodePublicStreamRef,
} from "@/lib/stream-share";

/**
 * Privacy-safe link-preview metadata (#906):
 * Decodes the ref locally with zero RPC calls and omits all amounts and
 * participant addresses from OpenGraph / Twitter preview cards.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ ref: string }>;
}): Promise<Metadata> {
  const { ref } = await params;
  return buildPublicStreamMetadata(ref);
}

const NATIVE_XLM_SACS: Record<string, string> = {
  testnet: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  public: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
};

function resolveAssetDisplay(token: string, network: "testnet" | "public") {
  const override = process.env.NEXT_PUBLIC_NATIVE_XLM_CONTRACT_ID;
  if (token === NATIVE_XLM_SACS[network] || (override && token === override)) {
    return { code: "XLM", decimals: 7 };
  }
  return null;
}

export default async function PublicStreamSharePage({
  params,
}: {
  params: Promise<{ ref: string }>;
}) {
  const { ref } = await params;
  const decoded = decodePublicStreamRef(ref);

  if (!decoded) {
    return <PublicStreamView state={{ kind: "malformed", rawRef: ref }} />;
  }

  const target = checkPublicShareTarget(
    decoded,
    APP_NETWORK_LABEL,
    APP_CONTRACT_ID
  );
  if (!target.ok) {
    return (
      <PublicStreamView
        state={{
          kind: "wrong-network",
          streamId: decoded.streamId,
          linkNetwork: target.linkNetwork,
          appNetwork: target.appNetwork,
          contractMismatch: target.reason === "wrong-contract",
        }}
      />
    );
  }

  const read = await readPublicStream(decoded.streamId);
  if (read.status === "not-found") {
    return (
      <PublicStreamView
        state={{
          kind: "not-found",
          streamId: decoded.streamId,
          network: decoded.network,
        }}
      />
    );
  }
  if (read.status === "archived") {
    return (
      <PublicStreamView
        state={{
          kind: "archived",
          streamId: decoded.streamId,
          network: decoded.network,
          reason: read.reason,
        }}
      />
    );
  }
  if (read.status === "unavailable") {
    return (
      <PublicStreamView
        state={{
          kind: "unavailable",
          streamId: decoded.streamId,
          network: decoded.network,
          reason: read.reason,
        }}
      />
    );
  }

  return (
    <PublicStreamView
      state={{
        kind: "ok",
        network: decoded.network,
        stream: read.stream,
        initialAvailable: read.available,
        assetMeta: resolveAssetDisplay(read.stream.token, decoded.network),
      }}
    />
  );
}
