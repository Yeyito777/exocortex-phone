/** Settings → Secrets: saves a named value in whale's `secrets` store, over SSH only. */
import { useState } from "preact/hooks";
import { saveSecret } from "../../state/ops/update-server";
import { useApp } from "../context";
import { registerSettingsSection, SwitchRow } from "./sections";

const text = (e: Event) => (e.target as HTMLInputElement).value;
const plain = { autocomplete: "off", autocapitalize: "off", autocorrect: "off", spellcheck: false } as const;

function Secrets() {
  const app = useApp();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The name whale already holds: saving again overwrites it. */
  const [taken, setTaken] = useState("");
  const replace = taken !== "" && taken === name;
  const save = async () => {
    if (busy || !name || !value) return;
    setBusy(true);
    setError(null);
    try {
      if (!await saveSecret(app.bridge, name, value, replace)) { setTaken(name); return; }
      app.haptic("light");
      app.ui.toast(`${name} saved`);
      setName("");
      setValue("");
      setShown(false);
      setTaken("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="secret-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <input class="ops-input mono" {...plain} placeholder="Name" aria-label="Secret name" value={name}
        onInput={(e) => setName(text(e).toUpperCase().replace(/[^A-Z0-9]/g, "_").slice(0, 64))} />
      <input class="ops-input mono" {...plain} type={(shown ? "text" : "password") as "password"} placeholder="Value" aria-label="Secret value" value={value}
        onInput={(e) => setValue(text(e))} />
      <SwitchRow label="Show value" on={shown} onToggle={() => setShown(!shown)} />
      {replace && <div class="meta">{name} is already saved.</div>}
      {error && <div class="meta error-text">{error}</div>}
      <button class="btn" type="submit" disabled={busy || !name || !value}>{busy ? "Saving" : replace ? "Replace" : "Save"}</button>
    </form>
  );
}

registerSettingsSection({ id: "secrets", title: "Secrets", order: 1, Component: Secrets });
