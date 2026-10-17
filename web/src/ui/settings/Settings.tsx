import { useApp } from "../context";
import { TopBar } from "../common/TopBar";
import { IconChevronRight } from "../icons";
import { settingsSections } from "./sections";
import "./settings.css";

export function SettingsPage() {
  const app = useApp();
  return (
    <div class="settings-page">
      <TopBar
        page={0}
        left={<span class="topbar-title">Settings</span>}
        right={<button class="icon-btn" aria-label="Back to chats" onClick={() => app.setPage("sidebar")}><IconChevronRight /></button>}
      />
      <div class="settings-scroll">
        {settingsSections().map(({ id, title, Component }) => (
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
