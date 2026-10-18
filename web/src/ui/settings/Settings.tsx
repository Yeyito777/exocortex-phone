import { useEffect, useState } from "preact/hooks";
import { useApp } from "../context";
import { TopBar } from "../common/TopBar";
import { IconChevronRight } from "../icons";
import { lazy } from "../lazy";
import { settingsSections } from "./registry";
import "./settings.css";

/** The sections (./all.ts) are a lazy chunk: loaded when the page is first approached, else in idle time. */
const loadSections = lazy(() => import("./all"));

export function SettingsPage() {
  const app = useApp();
  const near = app.ui.page.value === "settings" || app.ui.paging.value;
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => { setError(null); loadSections().then(() => setLoaded(true), (e: unknown) => setError(e instanceof Error ? e.message : String(e))); };
  useEffect(() => { if (near && !loaded) load(); }, [near]);
  return (
    <div class="settings-page">
      <TopBar
        page={0}
        left={<span class="topbar-title">Settings</span>}
        right={<button class="icon-btn" aria-label="Back to chats" onClick={() => app.setPage("sidebar")}><IconChevronRight /></button>}
      />
      <div class="settings-scroll">
        {error && <div class="settings-load-error meta error-text">Settings could not load: {error} <button class="btn plain" onClick={load}>Retry</button></div>}
        {loaded && settingsSections().map(({ id, title, Component }) => (
          <section class="settings-section" key={id} data-section={id}>
            <h2 class="eyebrow settings-title">{title}</h2>
            <div class="settings-body"><Component /></div>
          </section>
        ))}
        <div style={{ height: "calc(var(--sab) + 24px)" }} />
      </div>
    </div>
  );
}
