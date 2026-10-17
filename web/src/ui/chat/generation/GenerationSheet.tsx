/**
 * Model / effort / speed inspector (PAR-276..282), opened from the chat title.
 *
 * Generation: provider, model, effort and speed pickers. Changing the
 * provider picks its first model; an unsupported effort becomes the model's
 * default; speed falls back to Standard when unsupported. Unknown or custom
 * values stay visible. "Apply" sends set_model → set_effort → set_fast_mode
 * for a chat, or edits a draft's sparse overrides (nothing on the wire).
 *
 * Daemon defaults: display-only snapshot; "Use as daemon default" and
 * "Reset daemon default to app default" are correlated by reqId and never
 * queued offline (state/generation.ts).
 */
import { useState } from "preact/hooks";
import type { App } from "../../../state/app";
import { formatDefaults } from "../../../state/generation";
import {
  modelInfo,
  normalizeEffort,
  providerInfo,
  speedLabel,
  supportsSpeed,
  type EffortLevel,
  type FastMode,
  type ModelId,
  type ProviderId,
} from "../../../state/models";
import { useApp } from "../../context";
import { IconChevronDown } from "../../icons";
import { confirmAction, openSheet } from "../../overlay/overlay";
import "./generation.css";

interface Form {
  provider: string;
  model: string;
  effort: string;
  fastMode: FastMode;
  delegation: boolean;
  legacy: boolean;
}

export function openGenerationSheet(app: App, convId: string | null, draftId: string): void {
  app.haptic("light");
  openSheet((close) => <GenerationSheet convId={convId} draftId={draftId} onDone={close} />, { title: convId ? "Model & effort" : "New chat model" });
}

function initialForm(app: App, convId: string | null, draftId: string): Form {
  const r = app.generation.resolve(convId, draftId);
  const o = convId ? null : app.generation.draftConfig(draftId);
  return {
    provider: r.provider ?? "",
    model: r.model ?? "",
    effort: r.effort ?? "",
    fastMode: r.fastMode,
    delegation: o?.delegation ?? false,
    legacy: o?.legacy ?? false,
  };
}

function GenerationSheet({ convId, draftId, onDone }: { convId: string | null; draftId: string; onDone(): void }) {
  const app = useApp();
  const providers = app.daemon.providers.value;
  const [form, setForm] = useState<Form>(() => initialForm(app, convId, draftId));
  const [makeDefault, setMakeDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const resolved = app.generation.resolve(convId, draftId);
  const ready = app.client.status.value === "ready";
  const streaming = app.isStreaming(convId);
  const snapshot = app.daemon.defaults.value;

  const p = providerInfo(providers, form.provider);
  const m = modelInfo(providers, form.provider, form.model);

  const chooseModel = (f: Form, model: ModelId): Form => {
    const next = { ...f, model };
    const info = modelInfo(providers, f.provider, model);
    if (info && !info.supportedEfforts.some((e) => e.effort === next.effort)) next.effort = normalizeEffort(providers, f.provider, model, null);
    if (next.fastMode && !supportsSpeed(providers, f.provider, model, next.fastMode)) next.fastMode = false;
    return next;
  };
  const chooseProvider = (id: string) => {
    const first = providerInfo(providers, id)?.models[0]?.id;
    setForm((f) => (first ? chooseModel({ ...f, provider: id }, first) : { ...f, provider: id, model: "", effort: "", fastMode: false }));
  };

  const empty = !form.provider || !form.model || !form.effort;
  const cannotApply = busy || empty || (convId ? streaming || !ready : false) || (makeDefault && !ready);
  const unchanged = form.provider === resolved.provider && form.model === resolved.model && form.effort === resolved.effort && form.fastMode === resolved.fastMode
    && (convId !== null || (form.delegation === !!app.generation.draftConfig(draftId).delegation && form.legacy === !!app.generation.draftConfig(draftId).legacy));

  const apply = async () => {
    if (cannotApply) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const sel = { provider: form.provider as ProviderId, model: form.model, effort: form.effort as EffortLevel, fastMode: form.fastMode };
      if (convId) {
        await app.generation.applyToConversation(convId, sel);
      } else {
        // A draft keeps only what differs from the daemon defaults.
        const d = snapshot?.defaults;
        const same = (k: "provider" | "model" | "effort" | "fastMode") => d && d[k] === sel[k];
        const allSame = same("provider") && same("model") && same("effort") && same("fastMode");
        app.generation.setDraftConfig(draftId, {
          ...(allSame ? {} : sel),
          ...(form.delegation ? { delegation: true } : {}),
          ...(form.legacy ? { legacy: true } : {}),
        });
      }
      if (makeDefault) {
        setNotice(await app.generation.setDefaults(sel, { draftId }));
        setMakeDefault(false);
      } else {
        app.haptic("light");
        onDone();
        return;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      app.bridge.send("haptics.notification", { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  const resetDefaults = () => confirmAction({
    title: "Reset daemon default?",
    message: "New chats will use the app default chosen by exocortexd.",
    confirm: "Reset daemon default to app default",
    run: async () => {
      setBusy(true); setError(null);
      try { setNotice(await app.generation.resetDefaults({ draftId })); }
      catch (err) { setError(err instanceof Error ? err.message : String(err)); }
      finally { setBusy(false); }
    },
  });

  const ctxTokens = convId ? (app.transcripts.peek(convId)?.state.value?.contextTokens ?? null) : null;
  const maxCtx = modelInfo(providers, resolved.provider, resolved.model)?.maxContext ?? null;
  const fmt = (n: number | null) => (n == null ? "?" : n.toLocaleString("en-US"));
  const efforts = m?.supportedEfforts ?? [];
  const speeds: FastMode[] = [false, ...(p?.supportsFastMode && m?.supportsFastMode !== false ? [true as const] : []), ...(m?.supportsUltrafastMode || form.fastMode === "ultrafast" ? ["ultrafast" as const] : [])];
  if (form.fastMode === true && !speeds.includes(true)) speeds.splice(1, 0, true);

  return (
    <div class="gen-sheet">
      {error && <div class="gen-msg error selectable" role="alert">{error}</div>}
      {notice && <div class="gen-msg selectable">{notice}</div>}

      <div class="gen-section eyebrow">Generation</div>
      <PickRow label="Provider" value={form.provider} display={p?.label ?? (form.provider || "Daemon default")}
        options={[...(p || !form.provider ? [] : [{ value: form.provider, label: form.provider }]), ...providers.map((x) => ({ value: x.id, label: x.label ?? x.id }))]}
        onChange={chooseProvider} disabled={busy} />
      <PickRow label="Model" value={form.model} display={m?.label ?? (form.model || "Daemon default")}
        options={[...(m || !form.model ? [] : [{ value: form.model, label: form.model }]), ...(p?.models ?? []).map((x) => ({ value: x.id, label: `${x.label}${x.supportsTools === false ? " · chat only" : ""}` }))]}
        onChange={(v) => setForm((f) => chooseModel(f, v))} disabled={busy} />
      <PickRow label="Effort" value={form.effort} display={form.effort || "Daemon default"}
        options={[...(efforts.some((e) => e.effort === form.effort) || !form.effort ? [] : [{ value: form.effort, label: form.effort }]), ...efforts.map((e) => ({ value: e.effort, label: `${e.effort}${e.effort === m?.defaultEffort ? " (default)" : ""}` }))]}
        onChange={(v) => setForm((f) => ({ ...f, effort: v }))} disabled={busy} />
      <div class="gen-row">
        <span class="gen-label">Speed</span>
        <div class="gen-seg" role="radiogroup" aria-label="Speed">
          {speeds.map((s) => (
            <button role="radio" aria-checked={form.fastMode === s} class={form.fastMode === s ? "on" : ""} disabled={busy}
              onClick={() => { app.haptic("selection"); setForm((f) => ({ ...f, fastMode: s })); }}>{speedLabel(s)}</button>
          ))}
        </div>
      </div>
      {!convId && (
        <>
          <SwitchRow label="Delegation" detail="Sent with the first message" on={form.delegation} onToggle={() => setForm((f) => ({ ...f, delegation: !f.delegation }))} />
          <SwitchRow label="Allow legacy models" on={form.legacy} onToggle={() => setForm((f) => ({ ...f, legacy: !f.legacy }))} />
        </>
      )}
      <SwitchRow label="Use as daemon default" detail="Also save this selection for new chats on the daemon" on={makeDefault} disabled={!ready || app.generation.defaultsBusy.value} onToggle={() => setMakeDefault((v) => !v)} />
      <div class="gen-buttons">
        <button class="gen-primary" disabled={cannotApply || (unchanged && !makeDefault)} onClick={() => void apply()}>
          {busy ? <span class="spinner" /> : convId ? "Apply configuration" : "Use for this draft"}
        </button>
        {!convId && !resolved.inherited && (
          <button class="gen-secondary" disabled={busy} onClick={() => { app.generation.inheritDefaults(draftId); app.haptic("light"); setForm(initialForm(app, convId, draftId)); }}>
            Use daemon defaults for this draft
          </button>
        )}
      </div>
      {convId && streaming && <div class="gen-note">Stop generation to change the model.</div>}

      <div class="gen-section eyebrow">Daemon defaults</div>
      {snapshot ? (
        <>
          <pre class="gen-defaults selectable">{formatDefaults(snapshot)}</pre>
          <div class="gen-buttons">
            <button class="gen-secondary danger" disabled={busy || !ready || app.generation.defaultsBusy.value || !snapshot.configured} onClick={resetDefaults}>
              Reset daemon default to app default
            </button>
          </div>
        </>
      ) : (
        <div class="gen-note">Waiting for defaults from the connected daemon.</div>
      )}

      {convId && (
        <>
          <div class="gen-section eyebrow">Activity</div>
          <div class="gen-row"><span class="gen-label">Connection</span><span class="gen-value">{ready ? "Ready" : "Connecting"}</span></div>
          <div class="gen-row"><span class="gen-label">Context</span><span class="gen-value selectable">{fmt(ctxTokens)} / Max {fmt(maxCtx)}</span></div>
        </>
      )}
    </div>
  );
}

function PickRow(props: { label: string; value: string; display: string; options: { value: string; label: string }[]; onChange(v: string): void; disabled?: boolean }) {
  const app = useApp();
  return (
    <label class={`gen-row gen-pick${props.disabled ? " disabled" : ""}`}>
      <span class="gen-label">{props.label}</span>
      <span class="gen-value">{props.display}</span>
      <IconChevronDown class="gen-chevron" />
      <select
        aria-label={props.label}
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => { app.haptic("selection"); props.onChange((e.currentTarget as HTMLSelectElement).value); }}
      >
        {!props.value && <option value="">Daemon default</option>}
        {props.options.map((o) => <option value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

function SwitchRow({ label, detail, on, onToggle, disabled }: { label: string; detail?: string; on: boolean; onToggle(): void; disabled?: boolean }) {
  const app = useApp();
  return (
    <button class="gen-row gen-switch" role="switch" aria-checked={on} disabled={disabled} onClick={() => { app.haptic("selection"); onToggle(); }}>
      <span class="gen-switch-text">
        <span class="gen-label">{label}</span>
        {detail && <span class="gen-detail">{detail}</span>}
      </span>
      <span class={`switch${on ? " on" : ""}`}><span /></span>
    </button>
  );
}
