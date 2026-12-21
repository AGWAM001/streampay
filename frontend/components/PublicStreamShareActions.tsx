"use client";

/**
 * Copy + client-side QR actions for a read-only public stream share link
 * (issue #906). Reuses `lib/share.ts` for canonical URL construction, clipboard
 * fallback, and local `uqr` SVG generation.
 */

import { useId, useMemo, useState, useSyncExternalStore } from "react";
import { useToast } from "./toast";
import { useT } from "@/lib/i18n/provider";
import { APP_CONTRACT_ID, APP_NETWORK_LABEL } from "@/lib/network";
import {
  canonicalPublicStreamUrl,
  copyText,
  shareQrSvg,
} from "@/lib/share";
import {
  encodePublicStreamRef,
  type PublicStreamNetwork,
} from "@/lib/stream-share";

const subscribeToOrigin = () => () => {};

export interface PublicStreamShareActionsProps {
  streamId: string;
  network?: PublicStreamNetwork;
  contractId?: string;
  showHeading?: boolean;
}

export default function PublicStreamShareActions({
  streamId,
  network = APP_NETWORK_LABEL,
  contractId = APP_CONTRACT_ID,
  showHeading = true,
}: PublicStreamShareActionsProps) {
  const t = useT();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const titleId = useId();

  const origin = useSyncExternalStore(
    subscribeToOrigin,
    () => window.location.origin,
    () => ""
  );

  const shareRef = useMemo(() => {
    try {
      return encodePublicStreamRef({ streamId, network, contractId });
    } catch {
      return "";
    }
  }, [streamId, network, contractId]);

  const url = origin && shareRef ? canonicalPublicStreamUrl(shareRef, origin) : "";
  const qr = url ? shareQrSvg(url) : "";

  async function handleCopy() {
    if (!url) return;
    const method = await copyText(url);
    if (method) {
      setCopied(true);
      toast.success(t("publicShare.copied"));
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      toast.error(t("publicShare.copyFailed"));
    }
  }

  return (
    <section
      className="share-actions"
      aria-labelledby={showHeading ? titleId : undefined}
      aria-label={showHeading ? undefined : t("publicShare.heading")}
    >
      {showHeading && (
        <h2 id={titleId} style={{ marginTop: 0 }}>
          {t("publicShare.heading")}
        </h2>
      )}
      <p className="muted">{t("publicShare.body")}</p>

      <div
        className="share-qr"
        role="img"
        aria-label={t("publicShare.qrLabel")}
        style={{
          width: 176,
          minHeight: 176,
          background: "var(--qr-surface)",
          borderRadius: 8,
          padding: 8,
          marginBottom: 12,
        }}
        dangerouslySetInnerHTML={{ __html: qr }}
      />

      <div className="row" style={{ alignItems: "center" }}>
        <code
          className="mono"
          style={{ wordBreak: "break-all", flex: 1, fontSize: 12 }}
        >
          {url || "…"}
        </code>
        <button
          type="button"
          className="copy-btn"
          onClick={handleCopy}
          aria-label={t("publicShare.copyLabel")}
        >
          {copied ? t("publicShare.copiedButton") : t("publicShare.copy")}
        </button>
      </div>
    </section>
  );
}
