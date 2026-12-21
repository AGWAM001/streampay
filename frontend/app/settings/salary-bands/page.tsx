"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  PAY_PERIODS,
  PERIOD_LABELS,
  validateSalaryBand,
  type PayPeriod,
  type SalaryBand,
} from "@/lib/stream-validation";
import { createBandId, upsertBand, removeBand } from "@/lib/payroll/bands";
import { loadSalaryBands, saveSalaryBands } from "@/lib/payroll/storage";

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
          // i18n-ignore: salary-band guardrail UI
          ← Dashboard
        </Link>
      </p>
      // i18n-ignore: salary-band guardrail UI
      <h1>Salary bands</h1>
      <p className="muted">
        // i18n-ignore: salary-band guardrail UI
        Optional guardrails against mistyped rates. Bands are stored in this
        browser only (off-chain) and produce warnings, never hard blocks. No
        bands configured means no warnings. This is not a contract policy and
        no price conversion is applied.
      </p>

      <section className="card">
        <h2>{editingId ? "Edit band" : "Add band"}</h2>
        <form onSubmit={handleSubmit} noValidate>
          <div className="row">
            <div>
              // i18n-ignore: salary-band guardrail UI
              <label htmlFor="band-role">Role / team label</label>
              <input
                id="band-role"
                type="text"
                value={form.role}
                onChange={(e) => setForm({ ...form, role: e.target.value })}
                // i18n-ignore: salary-band guardrail UI
                placeholder="Engineer"
              />
            </div>
            <div>
              // i18n-ignore: salary-band guardrail UI
              <label htmlFor="band-asset">Asset</label>
              <input
                id="band-asset"
                type="text"
                value={form.asset}
                onChange={(e) => setForm({ ...form, asset: e.target.value })}
                placeholder="XLM"
              />
            </div>
            <div>
              // i18n-ignore: salary-band guardrail UI
              <label htmlFor="band-period">Period</label>
              <select
                id="band-period"
                value={form.period}
                onChange={(e) =>
                  setForm({ ...form, period: e.target.value as PayPeriod })
                }
              >
                {PAY_PERIODS.map((period) => (
                  <option key={period} value={period}>
                    {PERIOD_LABELS[period]}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="row">
            <div>
              // i18n-ignore: salary-band guardrail UI
              <label htmlFor="band-min">Minimum per period</label>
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
              // i18n-ignore: salary-band guardrail UI
              <label htmlFor="band-max">Maximum per period</label>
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
            // i18n-ignore: salary-band guardrail UI
            Period lengths used when comparing a per-second stream rate:
            hourly = 1 hour (3,600 s), weekly = 7 days (604,800 s), monthly = 30
            days (2,592,000 s). If several bands match the same role and asset,
            the band with the highest minimum (then highest maximum, then
            smallest id) takes precedence.
          </p>
          {error && (
            <p role="alert" className="err">
              {error}
            </p>
          )}
          <div className="row">
            <button type="submit">{editingId ? "Save band" : "Add band"}</button>
            {editingId && (
              <button
                type="button"
                onClick={() => {
                  setEditingId(null);
                  setForm(EMPTY_FORM);
                  setError("");
                }}
              >
                // i18n-ignore: salary-band guardrail UI
                Cancel edit
              </button>
            )}
          </div>
        </form>
      </section>

      <section className="card">
        // i18n-ignore: salary-band guardrail UI
        <h2>Configured bands</h2>
        {bands.length === 0 ? (
          // i18n-ignore: salary-band guardrail UI
          <p className="muted">No salary bands configured. No warnings will be shown.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  // i18n-ignore: salary-band guardrail UI
                  <th>Role / team</th>
                  // i18n-ignore: salary-band guardrail UI
                  <th>Asset</th>
                  // i18n-ignore: salary-band guardrail UI
                  <th>Period</th>
                  // i18n-ignore: salary-band guardrail UI
                  <th>Min</th>
                  // i18n-ignore: salary-band guardrail UI
                  <th>Max</th>
                  // i18n-ignore: salary-band guardrail UI
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {bands.map((band) => (
                  <tr key={band.id}>
                    <td>{band.role}</td>
                    <td>{band.asset}</td>
                    <td>{PERIOD_LABELS[band.period]}</td>
                    <td className="mono">{band.min}</td>
                    <td className="mono">{band.max}</td>
                    <td style={{ display: "flex", gap: "8px" }}>
                      <button type="button" onClick={() => startEdit(band)}>
                        // i18n-ignore: salary-band guardrail UI
                        Edit
                      </button>
                      <button type="button" onClick={() => handleDelete(band.id)}>
                        // i18n-ignore: salary-band guardrail UI
                        Delete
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
