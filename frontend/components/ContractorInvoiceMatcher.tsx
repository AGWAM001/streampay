"use client";
import { useEffect, useState } from "react";
import { formatAmount } from "@/lib/format";
import { useLocale } from "@/lib/i18n/provider";
import { matchInvoice } from "@/lib/payroll/matching";
import { accountStreamPeriod, type AccountingEvent } from "@/lib/payroll/period-accounting";
import type { StreamView } from "@/lib/stream-types";

type Invoice = { id: string; reference: string; start: string; end: string; amount: string; note: string; reconciled: boolean };
type MatchResult = { earned: bigint; withdrawn: bigint; variance: bigint; variancePercent: number | null; classification: string };
type HistoryPage = { events?: AccountingEvent[]; next_cursor?: number | null; nextCursor?: number | null; error?: string };

async function loadStreamHistory(streamId: string, signal: AbortSignal): Promise<AccountingEvent[]> {
  const events: AccountingEvent[] = [];
  let after = 0;
  for (let page = 0; page < 1000; page += 1) {
    const response = await fetch(`/api/stream-history?stream_id=${encodeURIComponent(streamId)}&after=${after}&limit=1000`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`Stream history is unavailable (HTTP ${response.status}).`);
    const body = await response.json() as HistoryPage;
    if (!Array.isArray(body.events)) throw new Error("Stream history response is missing its events.");
    events.push(...body.events);
    const cursor = body.next_cursor ?? body.nextCursor ?? null;
    if (cursor === null || body.events.length === 0) return events;
    if (!Number.isSafeInteger(cursor) || cursor <= after) throw new Error("Stream history returned an invalid pagination cursor.");
    after = cursor;
  }
  throw new Error("Stream history exceeds the supported pagination limit.");
}

export default function ContractorInvoiceMatcher({ stream, decimals, assetCode }: { stream: StreamView; decimals: number; assetCode: string }) {
  const { t } = useLocale();
  const key = `streampay:invoice-reconciliation:${stream.id}`;
  const [reference, setReference] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [items, setItems] = useState<Invoice[]>([]);
  const [error, setError] = useState("");
  const [historyState, setHistoryState] = useState<{ streamId: string; status: "loading" | "loaded" | "error"; events: AccountingEvent[]; error: string }>({ streamId: stream.id, status: "loading", events: [], error: "" });

  useEffect(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(key) || "[]") as Invoice[];
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setItems(Array.isArray(stored) ? stored : []);
    } catch { setItems([]); }
  }, [key]);

  useEffect(() => {
    const controller = new AbortController();
    loadStreamHistory(stream.id, controller.signal)
      .then((events) => {
        if (!controller.signal.aborted) setHistoryState({ streamId: stream.id, status: "loaded", events, error: "" });
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setHistoryState({
            streamId: stream.id,
            status: "error",
            events: [],
            error: cause instanceof Error ? cause.message : "Unable to load stream history.",
          });
        }
      });
    return () => controller.abort();
  }, [stream.id]);

  const history = historyState.streamId === stream.id && historyState.status === "loaded" ? historyState.events : null;
  const historyError = historyState.streamId === stream.id && historyState.status === "error" ? historyState.error : "";
  const loadingHistory = historyState.streamId !== stream.id || historyState.status === "loading";

  let result: MatchResult | null = null;
  let calculationError = "";
  if (history && start && end && /^\d+$/.test(amount)) {
    const a = Math.floor(new Date(start).getTime() / 1000);
    const b = Math.floor(new Date(end).getTime() / 1000);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) {
      try {
        const accounting = accountStreamPeriod(stream, history, a, b);
        result = { earned: accounting.streamed, withdrawn: accounting.withdrawn, ...matchInvoice(BigInt(amount), accounting.streamed) };
      } catch (cause) {
        calculationError = cause instanceof Error ? cause.message : "Unable to calculate this period.";
      }
    }
  }

  function save(next: Invoice[]) {
    setItems(next);
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { setError("Unable to save in browser storage."); }
  }
  function add() {
    setError("");
    if (!result) { setError(calculationError || "Enter a valid amount and period with complete stream history."); return; }
    const startMs = new Date(start).getTime(), endMs = new Date(end).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) { setError("Invoice end must be later than its start."); return; }
    if (items.some((x) => { const oldStart = new Date(x.start).getTime(), oldEnd = new Date(x.end).getTime(); return Number.isFinite(oldStart) && Number.isFinite(oldEnd) && startMs < oldEnd && oldStart < endMs; })) {
      setError("This invoice period overlaps an existing invoice for the stream."); return;
    }
    save([{ id: String(Date.now()), reference, start, end, amount, note, reconciled: false }, ...items]);
    setReference(""); setStart(""); setEnd(""); setAmount(""); setNote("");
  }
  const percent = result === null ? "" : result.variancePercent === null ? t("invoice.percentUnavailable") : t("invoice.percent", { value: result.variancePercent.toFixed(2) });

  return (
    <section className="card" aria-labelledby="invoice-matcher-title">
      <h2 id="invoice-matcher-title">{t("invoice.title")}</h2>
      <p className="muted">{t("invoice.advisory")}</p>
      {loadingHistory && <p role="status">{/* // i18n-ignore: transient indexer loading status */}Loading indexed stream history…</p>}
      {historyError && <p role="alert" className="err">{historyError}</p>}
      <label>{t("invoice.reference")}<input value={reference} onChange={(e) => setReference(e.target.value)} /></label>
      <label>{t("invoice.periodStart")}<input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} /></label>
      <label>{t("invoice.periodEnd")}<input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} /></label>
      <label>{t("invoice.amount", { asset: assetCode })}<input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <label>{t("invoice.note")}<textarea value={note} onChange={(e) => setNote(e.target.value)} /></label>
      {result && <div aria-live="polite">
        <p>{t("invoice.streamed", { amount: formatAmount(result.earned, decimals), asset: assetCode })}</p>
        <p>{/* // i18n-ignore: metric label paired with a formatted token amount */}Withdrawn in period: {formatAmount(result.withdrawn, decimals)} {assetCode}</p>
        <p>{t("invoice.variance", { amount: formatAmount(result.variance, decimals), asset: assetCode, percent })}</p>
        <strong>{result.classification}</strong>
      </div>}
      {calculationError && <p role="alert" className="err">{calculationError}</p>}
      <p className="muted">{t("invoice.withdrawalsNote")}</p>
      {error && <p role="alert" className="err">{error}</p>}
      <button type="button" onClick={add} disabled={loadingHistory || !history}>{t("invoice.save")}</button>
      <h3>{t("invoice.saved")}</h3>
      {items.length === 0 ? <p>{t("invoice.none")}</p> : <ul>{items.map((x) => <li key={x.id}>
        <strong>{x.reference || "Invoice"}</strong> — {t("invoice.savedLine", { start: x.start, end: x.end, amount: x.amount })}
        {x.note && <p>{x.note}</p>}
        <button type="button" onClick={() => save(items.map((v) => v.id === x.id ? { ...v, reconciled: !v.reconciled } : v))}>{x.reconciled ? "Mark pending" : "Mark reconciled"}</button>{" "}— {x.reconciled ? "Reconciled" : "Pending"}
      </li>)}</ul>}
    </section>
  );
}
