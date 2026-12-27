/**
 * Chrono schedules (PAR-303/304): the conversation's schedules with cancel,
 * and a "New schedule" form — either the `/chrono` grammar with a live
 * preview, or a native date picker with a repeat and a message or command.
 */
import { useEffect, useState } from "preact/hooks";
import type { ChronoRepeat, ChronoScheduleSummary } from "../../../daemon/types";
import type { App } from "../../../state/app";
import { chronoPayloadLabel, chronoRepeatLabel, chronoShortId, CHRONO_USAGE, formatChronoDue, formatChronoResult, parseChronoArgs, type ChronoRequest } from "../../../state/ops/chrono";
import { useApp } from "../../context";
import { confirmAction, openSheet } from "../../overlay/overlay";
import { showNotice } from "../common";
import { useMinuteTick } from "../../time";

type Weekday = NonNullable<ChronoRepeat["weekdays"]>[number];
const DAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DAY_INDEX: Record<Weekday, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
type RepeatUnit = "none" | ChronoRepeat["unit"];

function pad(n: number): string { return String(n).padStart(2, "0"); }
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function defaultWhen(now = Date.now()): string {
  const t = new Date(now + 60 * 60_000);
  t.setMinutes(Math.ceil(t.getMinutes() / 5) * 5, 0, 0);
  return toLocalInput(t.getTime());
}

/** The structured form → a create request (weekday repeats start on the first matching day at that time). */
export function formRequest(form: { when: string; unit: RepeatUnit; interval: number; weekdays: Weekday[]; payload: string; command: boolean }, now = Date.now()): ChronoRequest | { error: string } {
  const at0 = new Date(form.when).getTime();
  if (!Number.isFinite(at0)) return { error: "Pick a date and time." };
  const payload = form.payload.trim();
  if (!payload) return { error: form.command ? "Add a shell command." : "Add a message to send." };
  let at = at0;
  let repeat: ChronoRepeat | undefined;
  if (form.unit !== "none") {
    const interval = Math.max(1, Math.floor(form.interval || 1));
    repeat = { unit: form.unit, ...(interval > 1 ? { interval } : {}) };
    if (form.unit === "week" && form.weekdays.length) {
      const wanted = new Set(form.weekdays.map((d) => DAY_INDEX[d]));
      const base = new Date(at0);
      let found = 0;
      for (let o = 0; o <= 7 && !found; o++) {
        const c = new Date(base.getFullYear(), base.getMonth(), base.getDate() + o, base.getHours(), base.getMinutes()).getTime();
        if (c > now && wanted.has(new Date(c).getDay())) found = c;
      }
      at = found || at0;
      repeat = { unit: "week", weekdays: DAYS.filter((d) => form.weekdays.includes(d)).sort((a, b) => DAY_INDEX[a] - DAY_INDEX[b]) };
    }
  }
  if (at <= now) return { error: "That time has already passed." };
  return { action: "create", at, ...(repeat ? { repeat } : {}), ...(form.command ? { command: payload.replace(/^!/, "").trim() } : { message: payload }) };
}

function ScheduleRow({ s, now, onCancel }: { s: ChronoScheduleSummary; now: number; onCancel(): void }) {
  return (
    <div class="chrono-row">
      <div class="chrono-main">
        <div class="chrono-due"><span class="chrono-id">{chronoShortId(s.id)}</span> {formatChronoDue(s.nextAt, now)}</div>
        <div class="meta">{chronoRepeatLabel(s)}{s.status !== "scheduled" ? ` · ${s.status}` : ""}</div>
        <div class={`chrono-payload selectable${s.kind === "command" ? " cmd" : ""}`}>{chronoPayloadLabel(s, 200)}</div>
      </div>
      <button class="btn destructive" onClick={onCancel} aria-label={`Cancel schedule ${chronoShortId(s.id)}`}>Cancel</button>
    </div>
  );
}

function NewSchedule({ convId, onDone }: { convId: string; onDone(): void }) {
  const app = useApp();
  const [mode, setMode] = useState<"pick" | "text">("pick");
  const [text, setText] = useState("");
  const [when, setWhen] = useState(defaultWhen());
  const [unit, setUnit] = useState<RepeatUnit>("none");
  const [interval, setRepeatEvery] = useState(1);
  const [weekdays, setWeekdays] = useState<Weekday[]>([]);
  const [payload, setPayload] = useState("");
  const [command, setCommand] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useMinuteTick();

  const parsed = mode === "text" ? (text.trim() ? parseChronoArgs(text, now) : null) : formRequest({ when, unit, interval, weekdays, payload, command }, now);
  const preview = parsed && !("error" in parsed) && parsed.action === "create"
    ? `${formatChronoDue(parsed.at, now)}${parsed.repeat ? ` · repeats every ${parsed.repeat.interval ?? 1} ${parsed.repeat.unit}${parsed.repeat.weekdays ? ` on ${parsed.repeat.weekdays.join(",")}` : ""}` : " · once"}${parsed.command ? " · shell" : ""}`
    : null;

  const submit = async () => {
    if (!parsed) return;
    if ("error" in parsed) { setError(parsed.error); return; }
    if (parsed.action !== "create") { setError("Use the list above to see or cancel schedules."); return; }
    setBusy(true);
    setError(null);
    try {
      const r = await app.ops.chronoRequest(convId, parsed);
      app.haptic("light");
      showNotice(app, formatChronoResult(r), r.warning ? { level: "warning", reader: true } : {});
      setText(""); setPayload("");
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="chrono-new">
      <div class="ops-section-title"><span class="eyebrow">New schedule</span>
        <span class="seg">
          <button class={mode === "pick" ? "on" : ""} onClick={() => setMode("pick")}>Pick time</button>
          <button class={mode === "text" ? "on" : ""} onClick={() => setMode("text")}>Type it</button>
        </span>
      </div>
      {mode === "text" ? (
        <>
          <input class="ops-input" placeholder="in 2h check the deploy · every weekday at 8:30 !make test" value={text} autocapitalize="off" autocorrect="off" onInput={(e) => { setText((e.target as HTMLInputElement).value); setError(null); }} />
          {parsed && "error" in parsed && text.trim() && <pre class="meta chrono-help">{parsed.error === CHRONO_USAGE ? CHRONO_USAGE : parsed.error}</pre>}
          {!text.trim() && <pre class="meta chrono-help">{CHRONO_USAGE.split("\n").slice(1).join("\n")}</pre>}
        </>
      ) : (
        <>
          <label class="chrono-field"><span class="meta">When</span>
            <input class="ops-input" type="datetime-local" value={when} onInput={(e) => setWhen((e.target as HTMLInputElement).value)} />
          </label>
          <label class="chrono-field"><span class="meta">Repeat</span>
            <span class="chrono-repeat">
              <select class="ops-input" value={unit} onChange={(e) => setUnit((e.target as HTMLSelectElement).value as RepeatUnit)}>
                <option value="none">Once</option>
                <option value="minute">Every N minutes</option>
                <option value="hour">Every N hours</option>
                <option value="day">Every N days</option>
                <option value="week">Weekly</option>
                <option value="month">Every N months</option>
              </select>
              {unit !== "none" && (unit !== "week" || !weekdays.length) && (
                <input class="ops-input chrono-interval" type="number" inputMode="numeric" min={1} value={interval} aria-label="Interval" onInput={(e) => setRepeatEvery(Number((e.target as HTMLInputElement).value) || 1)} />
              )}
            </span>
          </label>
          {unit === "week" && (
            <div class="chrono-days" role="group" aria-label="Weekdays">
              {DAYS.map((d) => (
                <button key={d} class={weekdays.includes(d) ? "on" : ""} aria-pressed={weekdays.includes(d)} onClick={() => { app.haptic("selection"); setWeekdays(weekdays.includes(d) ? weekdays.filter((x) => x !== d) : [...weekdays, d]); }}>{d.slice(0, 2)}</button>
              ))}
            </div>
          )}
          <div class="seg chrono-kind">
            <button class={!command ? "on" : ""} onClick={() => setCommand(false)}>Message</button>
            <button class={command ? "on" : ""} onClick={() => setCommand(true)}>Shell command</button>
          </div>
          <textarea class={`ops-input ops-textarea${command ? " mono" : ""}`} rows={2} placeholder={command ? "make test" : "Message that starts a turn"} value={payload} autocapitalize={command ? "off" : "sentences"} onInput={(e) => { setPayload((e.target as HTMLTextAreaElement).value); setError(null); }} />
        </>
      )}
      <div class="chrono-submit">
        <span class="meta chrono-preview">{preview ?? ""}</span>
        <button class="btn primary" disabled={busy || !parsed || "error" in parsed} onClick={() => void submit()}>{busy ? "Scheduling…" : "Schedule"}</button>
      </div>
      {error && <div class="meta error-text ops-error">{error}</div>}
    </div>
  );
}

function ChronoView({ convId }: { convId: string }) {
  const app = useApp();
  const state = app.ops.chronoState(convId).value;
  const now = useMinuteTick();
  const list = () => void app.ops.chronoRequest(convId, { action: "list" }).catch(() => {});
  useEffect(list, [convId]);
  const cancel = (id: string, title: string) => confirmAction({
    title: id === "all" ? "Cancel every schedule?" : `Cancel ${chronoShortId(id)}?`,
    message: title,
    confirm: id === "all" ? "Cancel all" : "Cancel schedule",
    run: () => app.ops.chronoRequest(convId, { action: "cancel", scheduleId: id }).then((r) => { app.haptic("light"); showNotice(app, formatChronoResult(r), r.warning ? { level: "warning", reader: true } : {}); }, (e: unknown) => app.ui.toast(String(e instanceof Error ? e.message : e), "error")),
  });
  return (
    <div class="ops-sheet">
      <div class="ops-scroll ops-pad">
        <div class="ops-section-title">
          <span class="eyebrow">Schedules{state.at ? ` (${state.schedules.length})` : ""}</span>
          <span class="ops-title-actions">
            {state.loading && <span class="spinner" />}
            {state.schedules.length > 1 && <button class="btn plain destructive" onClick={() => cancel("all", `${state.schedules.length} schedules`)}>Cancel all</button>}
            <button class="btn plain" onClick={list}>Refresh</button>
          </span>
        </div>
        {state.error && <div class="meta error-text">{state.error}</div>}
        {state.at > 0 && !state.schedules.length && <div class="ops-empty">No Chrono schedules in this conversation.</div>}
        {state.schedules.map((s) => <ScheduleRow key={s.id} s={s} now={now} onCancel={() => cancel(s.id, s.title || chronoPayloadLabel(s))} />)}
        <NewSchedule convId={convId} onDone={() => {}} />
      </div>
    </div>
  );
}

export function openChrono(app: App, convId: string): void {
  openSheet(() => <ChronoView convId={convId} />, { title: "Chrono", tall: true });
}
