"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import CashOutPreferenceCard, { summarizeAlerts } from "@/components/CashOutPreferenceCard";
import { useToast } from "@/components/toast";
import { useT } from "@/lib/i18n/provider";
import { fetchAnchorTerms, type TermsFetcher } from "@/lib/offramp/anchor-terms";
import {
  createPreference,
  loadCashOutPreferences,
  saveCashOutPreferences,
} from "@/lib/offramp/preference-store";
import {
  acknowledgeTerms,
  checkPreference,
  takeSnapshot,
  type AnchorTerms,
  type CashOutPreference,
  type PreferenceCheck,
} from "@/lib/offramp/preference-terms";

type Checks = Record<string, PreferenceCheck | "loading">;

/**
 * Lists saved cash-out preferences and re-checks each against the anchor's
 * current terms on load. Alerts are per-preference; "Keep" only hides the
 * banner for this visit (it re-alerts next visit), "Update snapshot" persists.
 */
export default function CashOutPreferences({
  fetchTerms = fetchAnchorTerms,
  now = () => Date.now(),
}: {
  fetchTerms?: TermsFetcher;
  now?: () => number;
}) {
  const toast = useToast();
  const t = useT();
  const [prefs, setPrefs] = useState<CashOutPreference[]>([]);
  const [checks, setChecks] = useState<Checks>({});
  const [kept, setKept] = useState<Set<string>>(new Set());
  const [form, setForm] = useState({ anchorId: "", transferServer: "", asset: "", typical: "" });
  const [formError, setFormError] = useState("");
  const started = useRef(false);

  const persist = useCallback((next: CashOutPreference[]) => {
    setPrefs(next);
    saveCashOutPreferences(next);
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const loaded = loadCashOutPreferences();
    setPrefs(loaded);
    setChecks(Object.fromEntries(loaded.map((p) => [p.id, "loading" as const])));
    void Promise.all(
      loaded.map(async (p) => {
        const check = checkPreference(p, await fetchTerms(p.transferServer, p.asset));
        if (check.status === "migrate") {
          // Legacy preference: snapshot silently, nothing to report.
          const snap = takeSnapshot(p, check.snapshot, now());
          setPrefs((cur) => {
            const next = cur.map((c) => (c.id === p.id ? { ...c, snapshot: snap } : c));
            saveCashOutPreferences(next);
            return next;
          });
          setChecks((c) => ({ ...c, [p.id]: { status: "ok" } }));
          return;
        }
        setChecks((c) => ({ ...c, [p.id]: check }));
        if (check.status === "changed") {
          toast.info(
            t("cashOut.toast", {
              asset: p.asset,
              anchor: p.anchorId,
              summary: summarizeAlerts(t, check.diff.alerts, p.asset),
            }),
            8000,
            `cashout-terms:${p.id}`
          );
        }
      })
    );
  }, [fetchTerms, now, toast, t]);

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    const typicalAmount = Number(form.typical);
    if (!form.anchorId || !form.transferServer || !form.asset || !(typicalAmount > 0)) {
      setFormError(t("cashOut.formFill"));
      return;
    }
    const lookup = await fetchTerms(form.transferServer, form.asset);
    if (lookup.status !== "ok") {
      setFormError(
        lookup.status === "delisted"
          ? t("cashOut.formDelisted", { asset: form.asset })
          : t("cashOut.formUnreadable")
      );
      return;
    }
    setFormError("");
    persist([
      ...prefs,
      createPreference(
        { anchorId: form.anchorId, transferServer: form.transferServer, asset: form.asset, typicalAmount },
        lookup.terms,
        now()
      ),
    ]);
    setForm({ anchorId: "", transferServer: "", asset: "", typical: "" });
  }

  function updateSnapshot(p: CashOutPreference, terms: AnchorTerms) {
    persist(prefs.map((c) => (c.id === p.id ? acknowledgeTerms(c, terms, now()) : c)));
    setChecks((c) => ({ ...c, [p.id]: { status: "ok" } }));
  }

  return (
    <div>
      {prefs.length === 0 && <p>{t("cashOut.empty")}</p>}
      {prefs.map((p) => {
        const check = checks[p.id] ?? "loading";
        // "Keep" hides the banner for this visit only; nothing is persisted.
        const shown: PreferenceCheck | "loading" =
          kept.has(p.id) && check !== "loading" && check.status === "changed" ? { status: "ok" } : check;
        return (
          <CashOutPreferenceCard
            key={p.id}
            preference={p}
            check={shown}
            onKeep={() => setKept((k) => new Set(k).add(p.id))}
            onUpdateSnapshot={(terms) => updateSnapshot(p, terms)}
          />
        );
      })}

      <form onSubmit={onAdd} aria-label={t("cashOut.formAria")}>
        <label>
          {t("cashOut.fieldAnchor")}
          <input value={form.anchorId} onChange={(e) => setForm({ ...form, anchorId: e.target.value })} />
        </label>
        <label>
          {t("cashOut.fieldServer")}
          <input
            type="url"
            value={form.transferServer}
            onChange={(e) => setForm({ ...form, transferServer: e.target.value })}
          />
        </label>
        <label>
          {t("cashOut.fieldAsset")}
          <input value={form.asset} onChange={(e) => setForm({ ...form, asset: e.target.value })} />
        </label>
        <label>
          {t("cashOut.fieldAmount")}
          <input
            inputMode="decimal"
            value={form.typical}
            onChange={(e) => setForm({ ...form, typical: e.target.value })}
          />
        </label>
        <button type="submit">{t("cashOut.save")}</button>
        {formError && <p role="alert">{formError}</p>}
      </form>
    </div>
  );
}
