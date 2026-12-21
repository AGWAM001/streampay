"use client";

import Link from "next/link";
import SettingsNav from "@/components/SettingsNav";
import ScreeningReviewQueue from "@/components/ScreeningReviewQueue";
import { useT } from "@/lib/i18n/provider";

export default function ScreeningSettingsPage() {
  const t = useT();

  return (
    <main className="wrap">
      <div style={{ marginBottom: 16 }}>
        <Link href="/settings" style={{ fontSize: 13, color: "var(--muted)" }}>
          {t("screening.backToSettings")}
        </Link>
      </div>
      <SettingsNav />
      <header style={{ margin: "20px 0" }}>
        <h1>{t("screening.title")}</h1>
        <p className="muted">{t("screening.pageIntro")}</p>
      </header>
      <ScreeningReviewQueue />
    </main>
  );
}
