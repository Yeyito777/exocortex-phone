/**
 * Local file links (PAR-338): `resolve_file_link {convId, target}` →
 * `file_link_resolved` (path, kind, size — never content). Shown in a sheet
 * with a "Copy path" button. The daemon resolves relative and `~/` paths in
 * the conversation's own context.
 */
import type { FileLinkResolvedEvent } from "../../daemon/types";
import type { App } from "../../state/app";
import { useEffect, useState } from "preact/hooks";
import { useApp } from "../context";
import { openSheet } from "../overlay/overlay";
import { IconCopy } from "../icons";
import { IconFile, IconFolderSmall } from "../reader/icons";
import { formatBytes } from "./fileenvelope";

export function resolveFileLink(app: App, convId: string, target: string): Promise<FileLinkResolvedEvent> {
  return app.client.request<FileLinkResolvedEvent>(
    { type: "resolve_file_link", reqId: app.client.newReqId("link"), convId, target },
    { timeoutMs: 15_000, accept: (e) => e.type === "file_link_resolved" },
  );
}

export function openFileLink(app: App, convId: string, target: string): void {
  app.haptic("light");
  openSheet(() => <FileLinkSheet convId={convId} target={target} />, { title: "File link" });
}

function FileLinkSheet({ convId, target }: { convId: string; target: string }) {
  const app = useApp();
  const [state, setState] = useState<{ status: "loading" } | { status: "ok"; e: FileLinkResolvedEvent } | { status: "error"; message: string }>({ status: "loading" });
  useEffect(() => {
    let live = true;
    resolveFileLink(app, convId, target).then(
      (e) => { if (live) setState({ status: "ok", e }); },
      (err: unknown) => { if (live) setState({ status: "error", message: err instanceof Error ? err.message : String(err) }); },
    );
    return () => { live = false; };
  }, [convId, target]);
  return (
    <div class="file-sheet">
      <div class="file-sheet-target meta selectable">{target}</div>
      {state.status === "loading" && <div class="file-sheet-row"><span class="spinner" /> <span class="meta">Resolving on the daemon host…</span></div>}
      {state.status === "error" && <div class="file-sheet-row error-text" role="alert">{state.message}</div>}
      {state.status === "ok" && (
        <>
          <div class="file-sheet-row">
            <span class="file-icon">{state.e.kind === "directory" ? <IconFolderSmall /> : <IconFile />}</span>
            <span class="file-sheet-path selectable">{state.e.path}</span>
          </div>
          <div class="file-sheet-meta meta">{state.e.kind === "directory" ? "Directory" : `File · ${formatBytes(state.e.size)}`} · on the daemon host</div>
          <div class="button-row">
            <button class="text-btn" onClick={() => app.copy(state.e.path)}><IconCopy /> Copy path</button>
          </div>
        </>
      )}
    </div>
  );
}
