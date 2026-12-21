"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  PAY_PERIODS,
  validateSalaryBand,
  type PayPeriod,
  type SalaryBand,
} from "@/lib/stream-validation";
import { createBandId, upsertBand, removeBand } from "@/lib/payroll/bands";
import { loadSalaryBands, saveSalaryBands } from "@/lib/payroll/storage";
import { useT } from "@/lib/i18n/provider";

const PERIOD_KEYS: Record<
  PayPeriod,
  | "salaryBands.period.per_second"
  | "salaryBands.period.hourly"
  | "salaryBands.period.weekly"
  | "salaryBands.period.monthly"
> = {
  per_second: "salaryBands.period.per_second",
  hourly: "salaryBands.period.hourly",
  weekly: "salaryBands.period.weekly",
  monthly: "salaryBands.period.monthly",
};

const EMPTY_FORM = {
  role: "",
  asset: "XLM",
  period: "monthly" as PayPeriod,
  min: "",
  max: "",
};

/**
 * Operator-side salary band settings. Bands are stored locally (off-chain) and
 * only drive warnings in stream creation and rate-change forms; contracts never
 * read them. If no bands are configured, no warnings appear anywhere.
 */
export default function SalaryBandsSettingsPage() {
  const t = useT();
  const [bands, setBands] = useState<SalaryBand[]>([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setBands(loadSalaryBands());
  }, []);

  function persist(next: SalaryBand[]) {
    setBands(next);
    saveSalaryBands(next);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const validation = validateSalaryBand(form);
    if (validation) {
      setError(validation);
      return;
    }
    const existing = bands.find((band) => band.id === editingId);
    const band: SalaryBand = {
      id: editingId ?? createBandId(),
      role: form.role.trim(),
      asset: form.asset.trim().toUpperCase(),
      period: form.period,
      min: form.min.trim(),
      max: form.max.trim(),
      createdAt: existing?.createdAt ?? Date.now(),
    };
    persist(upsertBand(bands, band));
    setForm(EMPTY_FORM);
    setEditingId(null);
    setError("");
  }

  function startEdit(band: SalaryBand) {
    setEditingId(band.id);
    setForm({
      role: band.role,
      asset: band.asset,
      period: band.period,
      min: band.min,
      max: band.max,
    });
    setError("");
  }

  function handleDelete(id: string) {
    persist(removeBand(bands, id));
    if (editingId === id) {
      setEditingId(null);
      setForm(EMPTY_FORM);
    }
  }

  return (
    <main className="wrap">
      <p>
        <Link href="/" style={{ color: "var(--accent2)" }}>
          {t("salaryBands.back")}
        </Link>
      </p>
      <h1>{t("salaryBands.title")}</h1>
      <p className="muted">
        {t("salaryBands.intro")}
      </p>

      <section className="card">
        <h2>{editingId ? t("salaryBands.editBand") : t("salaryBands.addBand")}</h2>
        <form onSubmit={handleSubmit} noValidate>
          <div className="row">
            <div>
              <label htmlFor="band-role">{t("salaryBands.roleTeamLabel")}</label>
              <input
                id="band-role"
                type="text"
                value={form.role}
                onChange={(e) => setForm({ ...form, role: e.target.value })}
                placeholder={t("salaryBands.rolePlaceholder")}
              />
            </div>
            <div>
              <label htmlFor="band-asset">{t("salaryBands.asset")}</label>
              <input
                id="band-asset"
                type="text"
                value={form.asset}
                onChange={(e) => setForm({ ...form, asset: e.target.value })}
                placeholder="XLM"
              />
            </div>
            <div>
              <label htmlFor="band-period">{t("salaryBands.period")}</label>
              <select
                id="band-period"
                value={form.period}
                onChange={(e) =>
                  setForm({ ...form, period: e.target.value as PayPeriod })
                }
              >
                {PAY_PERIODS.map((period) => (
                  <option key={period} value={period}>
                    {t(PERIOD_KEYS[period])}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="row">
            <div>
              <label htmlFor="band-min">{t("salaryBands.minPerPeriod")}</label>
              <input
                id="band-min"
                type="text"
                inputMode="decimal"
                value={form.min}
                onChange={(e) => setForm({ ...form, min: e.target.value })}
                placeholder="5000"
              />
            </div>
            <div>
              <label htmlFor="band-max">{t("salaryBands.maxPerPeriod")}</label>
              <input
                id="band-max"
                type="text"
                inputMode="decimal"
                value={form.max}
                onChange={(e) => setForm({ ...form, max: e.target.value })}
                placeholder="10000"
              />
            </div>
          </div>
          <p className="muted" style={{ fontSize: "0.85rem" }}>
            {t("salaryBands.periodLengths")}
          </p>
          {error && (
            <p role="alert" className="err">
              {error}
            </p>
          )}
          <div className="row">
            <button type="submit">{editingId ? t("salaryBands.saveBand") : t("salaryBands.addBand")}</button>
            {editingId && (
              <button
                type="button"
                onClick={() => {
                  setEditingId(null);
                  setForm(EMPTY_FORM);
                  setError("");
                }}
              >
                {t("salaryBands.cancelEdit")}
              </button>
            )}
          </div>
        </form>
      </section>

      <section className="card">
        <h2>{t("salaryBands.configured")}</h2>
        {bands.length === 0 ? (
          <p className="muted">{t("salaryBands.none")}</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>{t("salaryBands.roleTeam")}</th>
                  <th>{t("salaryBands.asset")}</th>
                  <th>{t("salaryBands.period")}</th>
                  <th>{t("salaryBands.min")}</th>
                  <th>{t("salaryBands.max")}</th>
                  <th>{t("salaryBands.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {bands.map((band) => (
                  <tr key={band.id}>
                    <td>{band.role}</td>
                    <td>{band.asset}</td>
                    <td>{t(PERIOD_KEYS[band.period])}</td>
                    <td className="mono">{band.min}</td>
                    <td className="mono">{band.max}</td>
                    <td style={{ display: "flex", gap: "8px" }}>
                      <button type="button" onClick={() => startEdit(band)}>
                        {t("salaryBands.edit")}
                      </button>
                      <button type="button" onClick={() => handleDelete(band.id)}>
                        {t("salaryBands.delete")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
