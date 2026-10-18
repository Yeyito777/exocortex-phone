/**
 * Read-only system prompt display (PAR-307 display half, PAR-308): this
 * conversation's pinned instructions and the effective system prompt
 * (`get_system_prompt {convId}`) in the reader. Nothing here writes
 * instructions.
 */
import { useEffect, useState } from "preact/hooks";
import type { App } from "../../../state/app";
import { useApp } from "../../context";
import { openSheet } from "../../overlay/overlay";
import { ReaderView } from "../../reader/Reader";

function SystemPromptView({ convId }: { convId: string | null }) {
  const app = useApp();
  const [tab, setTab] = useState<"effective" | "instructions">("effective");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const sp = app.ops.systemPrompt.value;
  const text = sp && sp.convId === (convId ?? "") ? sp.text : "";
  const instr = convId ? app.transcripts.peek(convId)?.messages.value.find((m) => m.kind === "instructions") : undefined;
  const instructions = instr && instr.kind === "instructions" ? instr.text : "";
  const load = () => {
    setLoading(true);
    setError(null);
    app.ops.loadSystemPrompt(convId).then(() => setLoading(false), (e: unknown) => { setLoading(false); setError(e instanceof Error ? e.message : String(e)); });
  };
  useEffect(load, [convId]);
  return (
    <div class="ops-sheet">
      <div class="ops-pad sp-tabs">
        <span class="seg">
          <button class={tab === "effective" ? "on" : ""} onClick={() => setTab("effective")}>Effective prompt</button>
          <button class={tab === "instructions" ? "on" : ""} onClick={() => setTab("instructions")} disabled={!convId}>Chat instructions</button>
        </span>
        {tab === "effective" && loading && <span class="spinner" />}
      </div>
      {error && tab === "effective" && <div class="meta error-text ops-pad">{error} <button class="btn plain" onClick={load}>Retry</button></div>}
      {tab === "effective"
        ? <ReaderView key="effective" title="Effective system prompt" text={text} empty={loading ? "Loading the effective system prompt…" : "No system prompt."} />
        : <ReaderView key="instructions" title="Conversation instructions" text={instructions} empty="This conversation has no instructions of its own. They are set from the TUI (/instructions)." />}
    </div>
  );
}

export function openSystemPrompt(app: App, convId: string | null): void {
  openSheet(() => <SystemPromptView convId={convId} />, { title: "System prompt", tall: true });
}
