"use client";

import Link from "next/link";
import CashOutPreferences from "@/components/CashOutPreferences";
import { useT } from "@/lib/i18n/provider";

export default function CashOutSettingsPage() {
  const t = useT();
  return (
    <main className="wrap">
      <div style={{ marginBottom: 16 }}>
        <Link href="/settings" style={{ fontSize: 13, color: "var(--muted)" }}>
          {t("cashOut.back")}
        </Link>
      </div>
      <h1>{t("cashOut.title")}</h1>
      <p style={{ color: "var(--muted)" }}>
        {t("cashOut.intro")}
      </p>
      <CashOutPreferences />
    </main>
  );
}
