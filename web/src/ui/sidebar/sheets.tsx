/**
 * Sidebar sheets: text prompts (new folder, rename), the conversation rename
 * sheet (title, emoji marks, generate title), the move picker, the folder
 * inspector (name, pin, mute, subfolder, instructions, delete) and delete
 * confirmations. All open through the shared overlay (`openSheet`), whose
 * sheets ride above the keyboard.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { App } from "../../state/app";
import { descendantFolderIds, displayTitle, folderKey, isWithinFolder, MARKS, markPrefix, type ItemKey } from "../../state/sidebar-model";
import { useApp } from "../context";
import { confirmAction, openActionSheet, openSheet } from "../overlay/overlay";
import { IconBell, IconBellOff, IconCheck, IconChevronRight, IconDoc, IconFolderFill, IconFolderPlus, IconPencil, IconPin, IconSparkle, IconTrash, IconTray } from "../icons";
import { focusField, primeKeyboard } from "./keyboard";

// ── text prompt ─────────────────────────────────────────────────────

interface PromptOptions {
  title: string;
  message?: string;
  placeholder: string;
  initial?: string;
  confirm: string;
  capitalize?: "words" | "sentences" | "off";
  /** Return an error message to keep the sheet open (the input is preserved). */
  submit(value: string): Promise<string | null | void>;
}

/** Call from inside the tap that opens it (keyboard priming). */
export function openTextPrompt(opts: PromptOptions): void {
  primeKeyboard();
  openSheet((close) => <TextPrompt opts={opts} close={close} />, { title: opts.title });
}

function TextPrompt({ opts, close }: { opts: PromptOptions; close: () => void }) {
  const [value, setValue] = useState(opts.initial ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => focusField(input.current, !!opts.initial), []);
  const blank = !value.trim();
  const go = async () => {
    if (blank || busy) return;
    setBusy(true);
    setError(null);
    try {
      const err = await opts.submit(value);
      if (err) setError(err);
      else close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="sbs sbs-prompt" onSubmit={(e) => { e.preventDefault(); void go(); }}>
      <input
        ref={input}
        class="sbs-input"
        value={value}
        placeholder={opts.placeholder}
        aria-label={opts.placeholder}
        autoCapitalize={opts.capitalize ?? "words"}
        autoCorrect="off"
        spellcheck={false}
        enterkeyhint="done"
        onInput={(e) => { setValue((e.target as HTMLInputElement).value); setError(null); }}
      />
      <div class={`sbs-message${error ? " error" : ""}`} role={error ? "alert" : undefined}>{error ?? opts.message ?? ""}</div>
      <div class="btn-row">
        <button type="button" class="btn secondary block" onClick={close}>Cancel</button>
        <button type="submit" class="btn primary block" disabled={blank || busy}>{busy ? <span class="spinner" /> : opts.confirm}</button>
      </div>
    </form>
  );
}

// ── folders ─────────────────────────────────────────────────────────

/** New folder prompt (PAR-065); `items` move into it (create_folder items). */
export function openNewFolder(app: App, parentId: string | null = null, items: readonly ItemKey[] = []): void {
  const where = parentId ? `inside “${app.sidebar.folderPath(parentId)}”` : "at the top level of the sidebar";
  openTextPrompt({
    title: parentId ? "New subfolder" : "New folder",
    message: items.length ? `${items.length === 1 ? "The selected item moves" : `${items.length} selected items move`} into the new folder, ${where}.` : `The folder will be created ${where}.`,
    placeholder: "Folder name",
    confirm: "Create",
    submit: async (name) => {
      await app.sidebarActions.createFolder(name, parentId, items);
      app.haptic("light");
      return null;
    },
  });
}

export function openRenameFolder(app: App, folderId: string): void {
  const f = app.sidebar.folders.peek().get(folderId);
  if (!f) return;
  openTextPrompt({
    title: "Rename folder",
    placeholder: "Folder name",
    initial: f.name,
    confirm: "Rename",
    submit: async (name) => {
      if (name.trim() === f.name) return null;
      return (await app.sidebarActions.renameFolder(folderId, name)) ? null : "The folder was not renamed.";
    },
  });
}

/** Delete folder: keep the children (unwrap) or trash everything (recursive). */
export function confirmDeleteFolder(app: App, folderId: string): void {
  const f = app.sidebar.folders.peek().get(folderId);
  if (!f) return;
  const act = app.sidebar.folderActivity.peek().get(folderId);
  const n = act?.count ?? 0;
  openActionSheet({
    title: `Delete “${f.name}”`,
    message: n ? `It contains ${n} ${n === 1 ? "chat" : "chats"}.` : "The folder is empty.",
    actions: [
      { label: "Remove folder shell; keep children", detail: "Its chats and subfolders move up one level", icon: <IconTray />, run: () => void app.sidebarActions.deleteFolder(folderId, "unwrap") },
      { label: "Move folder and children to trash", detail: "Undoable from the trash", icon: <IconTrash />, destructive: true, run: () => void app.sidebarActions.deleteFolder(folderId, "recursive") },
    ],
  });
}

/** Folder inspector (PAR-078): rename, pin, mute, subfolder, instructions, delete. */
export function openFolderInspector(app: App, folderId: string): void {
  const f = app.sidebar.folders.peek().get(folderId);
  if (!f) return;
  openSheet((close) => <FolderInspector folderId={folderId} close={close} />, { title: "Folder" });
}

function FolderInspector({ folderId, close }: { folderId: string; close: () => void }) {
  const app = useApp();
  const folder = app.sidebar.folders.value.get(folderId);
  const muted = app.sidebar.mutedFolders.value.has(folderId);
  const inheritedMute = muted && !folder?.muted;
  const [text, setText] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let alive = true;
    app.sidebarActions.loadFolderInstructions(folderId)
      .then((t) => { if (alive) setText(t); })
      .catch((e: unknown) => { if (alive) setLoadError(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, [folderId]);
  useEffect(() => { if (editing) focusField(area.current); }, [editing]);
  // The folder vanished (deleted elsewhere): nothing to inspect.
  useEffect(() => { if (!folder) close(); }, [!folder]);
  if (!folder) return null;

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await app.sidebarActions.setFolderInstructions(folderId, draft);
      setText(saved);
      setEditing(false);
      app.haptic("light");
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };
  const act = app.sidebar.folderActivity.value.get(folderId);
  return (
    <div class="sbs sbs-inspector">
      <div class="sbs-head">
        <span class="sbs-head-icon"><IconFolderFill /></span>
        <span class="sbs-head-text">
          <span class="sbs-head-title">{folder.name}</span>
          <span class="meta">{app.sidebar.folderPath(folder.parentId)} · {act?.count ?? 0} {act?.count === 1 ? "chat" : "chats"}</span>
        </span>
      </div>
      <div class="sbs-group">
        <Row icon={<IconPencil />} label="Rename" onClick={() => { primeKeyboard(); openRenameFolder(app, folderId); }} chevron />
        <Row icon={<IconPin />} label={folder.pinned ? "Unpin" : "Pin"} onClick={() => void app.sidebarActions.pinFolder(folderId, !folder.pinned)} />
        <Row
          icon={folder.muted ? <IconBell /> : <IconBellOff />}
          label={folder.muted ? "Unmute" : "Mute"}
          detail={inheritedMute ? "Muted by a parent folder" : folder.muted ? "Notifications and unread badges are off below this folder" : undefined}
          onClick={() => void app.sidebarActions.muteFolder(folderId, !folder.muted)}
        />
        <Row icon={<IconFolderPlus />} label="Create subfolder" onClick={() => openNewFolder(app, folderId)} chevron />
      </div>
      <div class="sbs-section-title eyebrow"><IconDoc /> Folder instructions</div>
      {editing ? (
        <div class="sbs-instructions-edit">
          <textarea
            ref={area}
            class="sbs-textarea"
            value={draft}
            placeholder="AGENTS.md for this folder"
            aria-label="Folder instructions"
            autoCapitalize="sentences"
            onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
          />
          {saveError && <div class="sbs-message error" role="alert">{saveError}</div>}
          <div class="btn-row">
            <button class="btn secondary block" onClick={() => { setEditing(false); setSaveError(null); }} disabled={saving}>Cancel</button>
            <button class="btn primary block" onClick={() => void save()} disabled={saving || draft.trim() === (text ?? "").trim()}>{saving ? <span class="spinner" /> : "Save"}</button>
          </div>
        </div>
      ) : (
        <div class="sbs-instructions">
          {loadError ? <div class="sbs-message error">{loadError}</div>
            : text === null ? <div class="sbs-loading"><span class="spinner" /> Loading…</div>
            : text.trim() ? <pre class="sbs-instructions-text selectable">{text}</pre>
            : <div class="sbs-empty-note">No instructions of its own.</div>}
          {text !== null && !loadError && (
            <button class="btn secondary sbs-edit-btn" onClick={() => { primeKeyboard(); setDraft(text); setEditing(true); }}>{text.trim() ? "Edit" : "Add instructions"}</button>
          )}
        </div>
      )}
      <div class="sbs-footnote">Instructions are inherited by conversations below this folder. Clearing removes only this folder’s document.</div>
      <div class="sbs-group">
        <Row icon={<IconTrash />} label="Delete folder…" destructive onClick={() => { close(); confirmDeleteFolder(app, folderId); }} />
      </div>
    </div>
  );
}

function Row(props: { icon: ComponentChildren; label: string; detail?: string | undefined; onClick(): void; destructive?: boolean; chevron?: boolean }) {
  return (
    <button class={`sbs-row${props.destructive ? " destructive" : ""}`} onClick={props.onClick}>
      <span class="sbs-row-icon">{props.icon}</span>
      <span class="sbs-row-text">
        <span class="sbs-row-label">{props.label}</span>
        {props.detail && <span class="sbs-row-detail">{props.detail}</span>}
      </span>
      {props.chevron && <span class="sbs-row-chevron"><IconChevronRight /></span>}
    </button>
  );
}

// ── conversations ───────────────────────────────────────────────────

/** Rename (PAR-068) with emoji marks (PAR-083) and Generate title (PAR-218). Call inside a tap. */
export function openRenameConversation(app: App, convId: string): void {
  if (!app.sidebar.conversations.peek().has(convId)) return;
  primeKeyboard();
  openSheet((close) => <RenameConversation convId={convId} close={close} />, { title: "Rename conversation" });
}

function RenameConversation({ convId, close }: { convId: string; close: () => void }) {
  const app = useApp();
  const conv = app.sidebar.conversations.value.get(convId);
  const [value, setValue] = useState(() => conv?.title.split("\n")[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => focusField(input.current, true), []);
  useEffect(() => { if (!conv) close(); }, [!conv]);
  if (!conv) return null;
  const mark = markPrefix(value);
  const setMark = (emoji: string) => {
    const bare = mark ? value.slice(mark.length + 1) : value;
    setValue(mark === emoji ? bare : `${emoji} ${bare}`);
    app.haptic("selection");
  };
  const submit = async () => {
    const title = value.trim();
    if (!title || busy) return;
    if (title === conv.title) { close(); return; }
    setBusy(true);
    const ok = await app.sidebarActions.renameConversation(convId, title);
    setBusy(false);
    if (ok) close();
    else setError("The conversation was not renamed.");
  };
  return (
    <form class="sbs sbs-prompt" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <input
        ref={input}
        class="sbs-input"
        value={value}
        placeholder="Title"
        aria-label="Conversation title"
        autoCapitalize="sentences"
        autoCorrect="off"
        enterkeyhint="done"
        onInput={(e) => { setValue((e.target as HTMLInputElement).value); setError(null); }}
      />
      <div class="sbs-marks" role="group" aria-label="Mark">
        {MARKS.map((m) => (
          <button type="button" key={m.emoji} class={`sbs-mark${mark === m.emoji ? " on" : ""}`} aria-label={`${m.label}${mark === m.emoji ? ", selected" : ""}`} aria-pressed={mark === m.emoji} onClick={() => setMark(m.emoji)}>
            {m.emoji}
          </button>
        ))}
      </div>
      <div class={`sbs-message${error ? " error" : ""}`}>{error ?? "Choosing the same mark again removes it."}</div>
      <div class="btn-row">
        <button
          type="button"
          class="btn secondary block"
          onClick={() => { close(); void app.sidebarActions.generateTitle(convId).then((ok) => ok && app.ui.toast("Generating a title…")); }}
        >
          <IconSparkle /> Generate
        </button>
        <button type="submit" class="btn primary block" disabled={!value.trim() || busy}>{busy ? <span class="spinner" /> : "Save"}</button>
      </div>
    </form>
  );
}

/** PAR-072 exact strings. */
export function confirmDeleteConversation(app: App, convId: string): void {
  const conv = app.sidebar.conversations.peek().get(convId);
  if (!conv) return;
  confirmAction({
    title: `Delete “${displayTitle(conv)}”?`,
    message: "The conversation will be moved to Exocortex’s undoable trash.",
    confirm: "Delete Conversation",
    run: () => void app.sidebarActions.deleteConversations([convId]),
  });
}

export function confirmDeleteMany(app: App, keys: readonly ItemKey[]): void {
  const convIds = keys.filter((k) => k.startsWith("c:")).map((k) => k.slice(2));
  const folderIds = keys.filter((k) => k.startsWith("f:")).map((k) => k.slice(2));
  const n = convIds.length;
  if (folderIds.length) {
    const m = folderIds.length;
    openActionSheet({
      title: `Delete ${n ? `${n} ${n === 1 ? "conversation" : "conversations"} and ` : ""}${m} ${m === 1 ? "folder" : "folders"}?`,
      message: "Everything inside the folders moves to the undoable trash too.",
      actions: [{
        label: "Move to trash", icon: <IconTrash />, destructive: true,
        run: async () => {
          // Plan before the first removal changes the tree. A selected
          // ancestor already trashes its descendants in one undoable step.
          const selected = new Set(folderIds);
          const roots = folderIds.filter((id) => !app.sidebar.folderAncestors(id).some((parent) => selected.has(parent)));
          for (const id of roots) if (!(await app.sidebarActions.deleteFolder(id, "recursive"))) return;
          if (convIds.length) await app.sidebarActions.deleteConversations(convIds);
        },
      }],
    });
    return;
  }
  if (n === 1) { confirmDeleteConversation(app, convIds[0]!); return; }
  confirmAction({
    title: `Move ${n} conversations to undoable trash?`,
    confirm: "Move to trash",
    run: () => void app.sidebarActions.deleteConversations(convIds),
  });
}

// ── move picker ─────────────────────────────────────────────────────

/** Move sheet: top level or any folder (tree), current location marked, invalid targets off. */
export function openMovePicker(app: App, keys: readonly ItemKey[], onMoved?: () => void): void {
  if (!keys.length) return;
  const n = keys.length;
  const one = keys[0]!;
  const label = n > 1 ? `${n} items`
    : one.startsWith("f:") ? app.sidebar.folders.peek().get(one.slice(2))?.name ?? "Folder"
    : displayTitle(app.sidebar.conversations.peek().get(one.slice(2)) ?? { title: "" });
  openSheet((close) => <MovePicker keys={keys} close={close} {...(onMoved ? { onMoved } : {})} />, { title: `Move ${label}` });
}

function MovePicker({ keys, close, onMoved }: { keys: readonly ItemKey[]; close: () => void; onMoved?: () => void }) {
  const app = useApp();
  const folders = app.sidebar.folders.value;
  const convs = app.sidebar.conversations.value;
  const [filter, setFilter] = useState("");
  const parents = useMemo(() => {
    const out = new Set<string | null>();
    for (const k of keys) {
      const id = k.slice(2);
      const p = k.startsWith("c:") ? convs.get(id)?.folderId ?? null : folders.get(id)?.parentId ?? null;
      out.add(p && folders.has(p) ? p : null);
    }
    return out;
  }, [keys, folders, convs]);
  const blocked = useMemo(() => {
    const out = new Set<string>();
    for (const k of keys) if (k.startsWith("f:")) for (const id of descendantFolderIds({ conversations: convs, folders }, k.slice(2))) out.add(id);
    return out;
  }, [keys, folders]);
  // Folders in tree order (pinned first, then sortOrder), with depth.
  const tree = useMemo(() => {
    const children = app.sidebar.children.peek();
    const out: { id: string; name: string; depth: number; path: string }[] = [];
    const walk = (parent: string | null, depth: number, path: string) => {
      for (const i of children.get(parent) ?? []) {
        if (i.type !== "folder") continue;
        const p = path ? `${path} / ${i.folder.name}` : i.folder.name;
        out.push({ id: i.id, name: i.folder.name, depth, path: p });
        walk(i.id, depth + 1, p);
      }
    };
    walk(null, 0, "");
    return out;
  }, [folders]);
  const q = filter.trim().toLowerCase();
  const shown = q ? tree.filter((f) => f.path.toLowerCase().includes(q)) : tree;
  const allHere = (id: string | null) => parents.size === 1 && parents.has(id);
  const move = (id: string | null) => {
    close();
    app.haptic("light");
    void app.sidebarActions.moveItems(keys, id).then((ok) => {
      if (!ok) return;
      onMoved?.();
      const k = keys[0];
      if (k) app.sidebarActions.revealItem(k, true);
    });
  };
  const sameParentOk = (id: string) => !blocked.has(id) && !(folders.get(id) && keys.some((k) => k.startsWith("f:") && isWithinFolder({ conversations: convs, folders }, k.slice(2), id)));
  return (
    <div class="sbs sbs-move">
      {tree.length > 10 && (
        <label class="sbs-filter">
          <input value={filter} placeholder="FILTER FOLDERS" autoCapitalize="off" autoCorrect="off" spellcheck={false} onInput={(e) => setFilter((e.target as HTMLInputElement).value)} aria-label="Filter folders" />
        </label>
      )}
      <div class="sbs-move-list">
        {!q && (
          <PickRow name="Top level" depth={0} current={allHere(null)} disabled={allHere(null)} icon={<IconTray />} onPick={() => move(null)} />
        )}
        {shown.map((f) => (
          <PickRow
            key={f.id}
            name={q ? f.path : f.name}
            depth={q ? 0 : f.depth + (q ? 0 : 1)}
            current={allHere(f.id)}
            disabled={allHere(f.id) || !sameParentOk(f.id)}
            icon={<IconFolderFill />}
            onPick={() => move(f.id)}
          />
        ))}
        {q && !shown.length && <div class="sbs-empty-note">No folder matches “{filter.trim()}”.</div>}
      </div>
      <button
        class="sbs-row"
        onClick={() => { close(); openNewFolder(app, null, keys.filter((k) => app.sidebar.itemExists(k))); }}
      >
        <span class="sbs-row-icon"><IconFolderPlus /></span>
        <span class="sbs-row-text"><span class="sbs-row-label">New folder…</span><span class="sbs-row-detail">Create one and move {keys.length === 1 ? "it" : "them"} there</span></span>
      </button>
    </div>
  );
}

function PickRow(props: { name: string; depth: number; current: boolean; disabled: boolean; icon: ComponentChildren; onPick(): void }) {
  return (
    <button class={`sbs-pick${props.current ? " current" : ""}`} disabled={props.disabled} onClick={props.onPick} style={{ paddingLeft: `${16 + props.depth * 14}px` }}>
      <span class="sbs-pick-icon">{props.icon}</span>
      <span class="sbs-pick-name">{props.name}</span>
      {props.current && <span class="sbs-pick-current"><IconCheck /> here</span>}
    </button>
  );
}

export { folderKey };
