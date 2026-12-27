/** SidebarActions on FakeBridge + scripted daemon: optimistic, verified sidebar mutations (PAR-073/074/079). */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event, FolderSummary } from "../src/daemon/types";
import { App } from "../src/state/app";
import { NOT_APPLIED } from "../src/state/sidebar-actions";
import * as overlay from "../src/ui/overlay/overlay";
import { openSidebarMenu } from "../src/ui/sidebar/menus";
import { closeMenu, menu } from "../src/ui/sidebar/interaction";
import { confirmDeleteMany } from "../src/ui/sidebar/sheets";
import { FakeDaemon, summary } from "./fake-daemon";
import { tick, until } from "./helpers";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

const folder = (id: string, extra: Partial<FolderSummary> = {}): FolderSummary => ({ id, name: id, parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 0, ...extra });

async function ready(convs = [summary("a", { sortOrder: 0 }), summary("b", { sortOrder: 1 }), summary("c", { sortOrder: 2, folderId: "f" })], folders = [folder("f", { sortOrder: 5 })], options: { sidebarUndoAck?: true } = {}) {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  app = new App(bridge);
  await app.hydrate();
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong", ...options });
    if (!(cmd as { updateStatusOnly?: boolean }).updateStatusOnly) d.push({ type: "conversations_list", conversations: convs, folders }, { type: "queue_updated", messages: [] });
  });
  daemon.on("list_conversations", (cmd, d) => d.reply(cmd, { type: "conversations_list", conversations: convs, folders }));
  app.start();
  await until(() => app!.client.status.value === "ready" && app!.sidebar.loaded.value);
  return { app, daemon, bridge };
}

const lastToast = (a: App) => a.ui.toasts.value.at(-1)?.text ?? "";

describe("verified mutations", () => {
  test("pin applies at once and resolves on the daemon's patch; the barrier ping shares the reqId", async () => {
    const { app, daemon } = await ready();
    daemon.on("pin_conversation", (cmd, d) => d.push({ type: "sidebar_state_patched", conversations: [summary("b", { pinned: true, sortOrder: 0 })] }));
    const p = app.sidebarActions.pinConversation("b", true);
    expect(app.sidebar.conversations.value.get("b")?.pinned).toBe(true);
    expect(app.sidebar.rows.value[0]?.key).toBe("h:pinned");
    expect(await p).toBe(true);
    const pin = daemon.received.find((c) => c.type === "pin_conversation")!;
    const barrier = daemon.received.find((c) => c.type === "ping" && c.reqId === pin.reqId);
    expect(barrier).toMatchObject({ updateStatusOnly: true });
    expect(app.sidebar.pending.size).toBe(0);
  });

  test("a silently ignored command rolls back, refreshes and says so", async () => {
    const { app, daemon } = await ready();
    const ok = await app.sidebarActions.markConversation("a", true); // the fake daemon ignores it (only the barrier pong)
    expect(ok).toBe(false);
    expect(app.sidebar.conversations.value.get("a")?.marked).toBe(false);
    expect(lastToast(app)).toBe(NOT_APPLIED);
    await until(() => daemon.types().includes("list_conversations"));
  });

  test("a refused move is rolled back with the daemon's correlated list", async () => {
    const { app, daemon } = await ready();
    daemon.on("move_sidebar_items", (cmd, d) => d.reply(cmd, { type: "conversations_list", conversations: [summary("a"), summary("b", { sortOrder: 1 }), summary("c", { sortOrder: 2, folderId: "f" })], folders: [folder("f", { sortOrder: 5 })] }));
    const p = app.sidebarActions.moveItems(["c:a"], "f");
    expect(app.sidebar.conversations.value.get("a")?.folderId).toBe("f");
    expect(await p).toBe(false);
    expect(app.sidebar.conversations.value.get("a")?.folderId ?? null).toBe(null);
    expect(lastToast(app)).toBe("Could not move “chat a”; the sidebar was restored.");
  });

  test("a matching placement in a peer patch cannot mask our correlated move refusal", async () => {
    const { app, daemon } = await ready();
    daemon.on("move_sidebar_items", (cmd, d) => d.push(
      { type: "sidebar_state_patched", conversations: [summary("a", { folderId: "f" })] },
      { type: "conversations_list", reqId: cmd.reqId, conversations: [summary("a")], folders: [folder("f")] },
    ));
    expect(await app.sidebarActions.moveItems(["c:a"], "f")).toBe(false);
    expect(app.sidebar.conversations.value.get("a")?.folderId).toBeNull();
    expect(lastToast(app)).toContain("the sidebar was restored");
  });

  test("offline folder counts match saved rows during an unconfirmed move", async () => {
    const { app, daemon, bridge } = await ready([
      summary("a", { folderId: "source", unread: true, unreadCount: 4 }),
    ], [folder("source"), folder("target")]);
    app.sidebar.toggleFolder("source", true);
    daemon.on("ping", () => {}); // hold the barrier until after the snapshot
    const move = app.sidebarActions.moveItems(["c:a"], "target");
    await until(() => daemon.types().includes("move_sidebar_items"));
    expect(app.sidebar.folderActivity.peek().get("target")?.unreadMessages).toBe(4);
    await app.flush();
    daemon.reply(daemon.received.find((c) => c.type === "move_sidebar_items")!, { type: "pong" });
    expect(await move).toBe(false);

    const restored = new App(bridge);
    try {
      await restored.hydrate();
      expect(restored.sidebar.conversations.peek().get("a")?.folderId).toBe("source");
      expect(restored.sidebar.folderActivity.peek().get("source")).toMatchObject({ count: 1, unreadMessages: 4 });
      expect(restored.sidebar.folderActivity.peek().get("target")).toMatchObject({ count: 0, unreadMessages: 0 });
    } finally {
      restored.dispose();
    }
  });

  test("an accepted move keeps its place across unrelated lists until the echo", async () => {
    const { app, daemon } = await ready();
    let reqId = "";
    daemon.on("move_sidebar_items", (cmd) => { reqId = cmd.reqId!; });
    daemon.on("ping", () => {}); // hold the barrier: this daemon answers later
    const p = app.sidebarActions.moveItems(["c:a"], "f");
    await until(() => !!reqId);
    // A stale list (predating the move) must not flicker the row back.
    daemon.push({ type: "conversations_list", conversations: [summary("a"), summary("b", { sortOrder: 1 }), summary("c", { sortOrder: 2, folderId: "f" })], folders: [folder("f", { sortOrder: 5 })] });
    await tick(5);
    expect(app.sidebar.conversations.value.get("a")?.folderId).toBe("f");
    daemon.push({ type: "sidebar_state_patched", conversations: [summary("a", { folderId: "f", sortOrder: 1 })] });
    daemon.push({ type: "pong", reqId });
    expect(await p).toBe(true);
    expect(app.sidebar.conversations.value.get("a")).toMatchObject({ folderId: "f", sortOrder: 1 });
  });

  test("a daemon error rejects the edit and shows the message", async () => {
    const { app, daemon } = await ready();
    daemon.on("rename_conversation", (cmd, d) => d.reply(cmd, { type: "error", convId: "a", message: "Conversation a not found" } as Event));
    expect(await app.sidebarActions.renameConversation("a", "New name")).toBe(false);
    expect(app.sidebar.conversations.value.get("a")?.title).toBe("chat a");
    expect(lastToast(app)).toBe("Could not rename: Conversation a not found");
  });

  test("rename resolves on its ack and settles on conversation_updated", async () => {
    const { app, daemon } = await ready();
    daemon.on("rename_conversation", (cmd, d) => {
      d.reply(cmd, { type: "ack", convId: "a" });
      d.push({ type: "conversation_updated", summary: summary("a", { title: (cmd as { title: string }).title }) });
    });
    expect(await app.sidebarActions.renameConversation("a", "🔥 Hot")).toBe(true);
    await until(() => app.sidebar.pending.size === 0);
    expect(app.sidebar.conversations.value.get("a")?.title).toBe("🔥 Hot");
  });
});

describe("delete, undo, redo", () => {
  test("sidebar history also undoes and redoes renames without claiming to trash the chat", async () => {
    const { app, daemon } = await ready();
    openSidebarMenu(app, { left: 20, top: 40, width: 40, height: 40 });
    const items = menu.peek()!.items;
    closeMenu();
    expect(items.map(item => item.label)).toContain("Undo");
    expect(items.map(item => item.label)).toContain("Redo");
    daemon.on("undo_delete", (_, d) => d.push({ type: "sidebar_state_patched", conversations: [summary("a", { title: "before" })] }));
    daemon.on("redo_delete", (_, d) => d.push({ type: "sidebar_state_patched", conversations: [summary("a", { title: "after" })] }));
    items.find(item => item.label === "Undo")!.run();
    await until(() => app.sidebarActions.snackbar.peek()?.action?.label === "Redo");
    expect(app.sidebarActions.snackbar.peek()?.text).toBe("Undone");
    expect(app.sidebar.conversations.peek().get("a")?.title).toBe("before");
    items.find(item => item.label === "Redo")!.run();
    await until(() => app.sidebarActions.snackbar.peek()?.action?.label === "Undo");
    expect(app.sidebarActions.snackbar.peek()?.text).toBe("Redone");
    expect(app.sidebar.conversations.peek().get("a")?.title).toBe("after");
  });

  test("delete removes the row at once, shows Undo; Undo restores and reveals it", async () => {
    const { app, daemon } = await ready();
    daemon.on("delete_conversation", (cmd, d) => d.push({ type: "conversation_deleted", convId: (cmd as { convId: string }).convId }));
    daemon.on("undo_delete", (cmd, d) => {
      d.reply(cmd, { type: "conversation_restored", summary: summary("b", { sortOrder: 1 }) });
      d.push({ type: "sidebar_state_patched", conversations: [summary("b", { sortOrder: 1 })] });
    });
    const p = app.sidebarActions.deleteConversations(["b"]);
    expect(app.sidebar.conversations.value.has("b")).toBe(false);
    expect(await p).toBe(true);
    const snack = app.sidebarActions.snackbar.value!;
    expect(snack.text).toBe("Moved to trash");
    expect(snack.action?.label).toBe("Undo");
    snack.action!.run();
    await until(() => app.sidebar.conversations.value.has("b"));
    await until(() => app.sidebarActions.snackbar.value?.action?.label === "Redo");
    expect(app.sidebarActions.reveal.value?.key).toBe("c:b");
  });

  for (const type of ["undo_delete", "redo_delete"] as const) {
    test(`a peer patch in an earlier batch cannot acknowledge ${type} on a supporting daemon`, async () => {
      const { app, daemon } = await ready(undefined, undefined, { sidebarUndoAck: true });
      daemon.on(type, (_, d) => d.push({ type: "sidebar_state_patched", conversations: [summary("a", { title: "peer" })] }));
      const action = type === "undo_delete" ? app.sidebarActions.undoDelete() : app.sidebarActions.redoDelete();
      await until(() => app.sidebar.conversations.peek().get("a")?.title === "peer");
      daemon.reply(daemon.received.find(c => c.type === type)!, { type: "error", message: "empty trash" });
      expect(await action).toBe(false);
      expect(lastToast(app)).toContain("empty trash");
      expect(app.sidebarActions.snackbar.peek()).toBeNull();
    });

    test(`a peer patch cannot mask a refusal of ${type} after native handoff`, async () => {
      const { app, daemon } = await ready();
      daemon.on(type, (cmd, d) => d.push(
        { type: "sidebar_state_patched", conversations: [summary("a", { title: "peer change" })] },
        { type: "error", reqId: cmd.reqId, message: "empty trash" },
      ));
      const result = await (type === "undo_delete" ? app.sidebarActions.undoDelete() : app.sidebarActions.redoDelete());
      expect(result).toBe(false);
      expect(lastToast(app)).toContain("empty trash");
      expect(app.sidebarActions.snackbar.peek()).toBeNull();
      expect(app.sidebar.conversations.peek().get("a")?.title).toBe("peer change");
    });

    test(`an unrelated sidebar patch cannot acknowledge ${type} before native handoff`, async () => {
      const { app, bridge, daemon } = await ready();
      let release!: () => void;
      bridge.handlers["channel.write"] = ({ data }) => {
        if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      app.client.send({ type: "list_tasks" });
      await until(() => !!release);
      daemon.on(type, (cmd, d) => d.reply(cmd, { type: "error", message: "empty trash" }));
      const action = type === "undo_delete" ? app.sidebarActions.undoDelete() : app.sidebarActions.redoDelete();
      daemon.push({ type: "sidebar_state_patched", conversations: [summary("a", { title: "peer change" })] });
      await until(() => app.sidebar.conversations.peek().get("a")?.title === "peer change");
      release();
      expect(await action).toBe(false);
      expect(daemon.types().filter(t => t === type)).toHaveLength(1);
      expect(lastToast(app)).toContain("empty trash");
      expect(app.sidebarActions.snackbar.peek()).toBeNull();
    });
  }

  test("a supporting daemon finishes Undo after the whole restore and reveals the first restored chat", async () => {
    const { app, daemon } = await ready(undefined, undefined, { sidebarUndoAck: true });
    daemon.on("undo_delete", (cmd, d) => {
      d.reply(cmd, { type: "conversation_restored", summary: summary("first") });
      d.reply(cmd, { type: "conversation_restored", summary: summary("second") });
      d.push({ type: "sidebar_state_patched", conversations: [summary("first"), summary("second")] });
    });
    const action = app.sidebarActions.undoDelete();
    await until(() => app.sidebar.conversations.peek().has("second"));
    const early = app.sidebarActions.snackbar.peek();
    daemon.reply(daemon.received.find(c => c.type === "undo_delete")!, { type: "ack" });
    expect(await action).toBe(true);
    expect(early).toBeNull();
    expect(app.sidebarActions.reveal.peek()?.key).toBe("c:first");
    expect(app.sidebarActions.snackbar.peek()?.text).toBe("Undone");
  });

  test("bulk delete sends one delete_conversations; Nothing to undo is reported", async () => {
    const { app, daemon } = await ready();
    daemon.on("delete_conversations", (cmd, d) => { for (const id of (cmd as { convIds: string[] }).convIds) d.push({ type: "conversation_deleted", convId: id }); });
    daemon.on("undo_delete", (cmd, d) => d.reply(cmd, { type: "error", message: "Nothing to undo" } as Event));
    expect(await app.sidebarActions.deleteConversations(["a", "b"])).toBe(true);
    expect(daemon.received.filter((c) => c.type === "delete_conversations")).toHaveLength(1);
    expect(app.sidebarActions.snackbar.value?.text).toBe("Moved 2 chats to trash");
    expect(await app.sidebarActions.undoDelete()).toBe(false);
    expect(lastToast(app)).toBe("Could not undo: Nothing to undo");
  });

  for (const first of ["parent", "child"] as const) {
    test(`bulk trash covers a nested folder once and continues to other chats (${first} selected first)`, async () => {
      const { app, daemon } = await ready([summary("other")], [folder("parent"), folder("child", { parentId: "parent" })]);
      daemon.on("delete_folder", (cmd, d) => {
        if (cmd.type === "delete_folder") d.push({ type: "sidebar_state_patched", removedFolderIds: cmd.folderId === "parent" ? ["parent", "child"] : ["child"] });
      });
      daemon.on("delete_conversation", (cmd, d) => d.push({ type: "conversation_deleted", convId: "other" }));
      const sheet = spyOn(overlay, "openActionSheet").mockImplementation(() => () => {});
      try {
        confirmDeleteMany(app, first === "parent" ? ["f:parent", "f:child", "c:other"] : ["f:child", "f:parent", "c:other"]);
        const action = sheet.mock.calls[0]![0].actions.find((a) => a.destructive)!;
        expect(daemon.types().includes("delete_folder")).toBe(false);
        await action.run();
        expect(daemon.types().filter((t) => t.startsWith("delete_"))).toEqual(["delete_folder", "delete_conversation"]);
        expect(app.sidebar.conversations.peek().size).toBe(0);
      } finally {
        sheet.mockRestore();
      }
    });
  }

  test("recursive folder delete hides the folder and its chats; unwrap keeps the chats", async () => {
    const { app, daemon } = await ready();
    daemon.on("delete_folder", (cmd, d) => {
      const c = cmd as { folderId: string; mode: string };
      if (c.mode === "recursive") d.push({ type: "conversation_deleted", convId: "c" });
      d.push({ type: "sidebar_state_patched", removedFolderIds: [c.folderId], ...(c.mode === "unwrap" ? { conversations: [summary("c", { folderId: null, sortOrder: 2 })] } : {}) });
    });
    const p = app.sidebarActions.deleteFolder("f", "recursive");
    expect(app.sidebar.folders.value.has("f")).toBe(false);
    expect(app.sidebar.conversations.value.has("c")).toBe(false);
    expect(await p).toBe(true);
    expect(app.sidebarActions.snackbar.value?.action?.label).toBe("Undo");
  });
});

describe("folders", () => {
  test("create_folder resolves with the new folder's id after its ack + patch", async () => {
    const { app, daemon } = await ready();
    daemon.on("create_folder", (cmd, d) => {
      d.reply(cmd, { type: "ack" });
      d.push({ type: "sidebar_state_patched", folders: [folder("new1", { name: (cmd as { name: string }).name, parentId: "f" })] });
    });
    const id = await app.sidebarActions.createFolder("  Research ", "f");
    expect(id).toBe("new1");
    expect(daemon.received.find((c) => c.type === "create_folder")).toMatchObject({ name: "Research", parentId: "f", items: [] });
    expect(app.sidebar.expanded.value.has("f")).toBe(true);
  });

  test("an empty folder name is refused locally; a daemon error rejects", async () => {
    const { app, daemon } = await ready();
    await expect(app.sidebarActions.createFolder("   ")).rejects.toThrow("Folder name cannot be empty");
    daemon.on("create_folder", (cmd, d) => d.reply(cmd, { type: "error", message: "Folder name cannot be empty" } as Event));
    await expect(app.sidebarActions.createFolder("x")).rejects.toThrow("Folder name cannot be empty");
  });

  test("folder instructions load and save", async () => {
    const { app, daemon } = await ready();
    daemon.on("load_folder_instructions", (cmd, d) => d.reply(cmd, { type: "folder_instructions_loaded", folderId: "f", text: "Be brief." }));
    daemon.on("set_folder_instructions", (cmd, d) => d.reply(cmd, { type: "folder_instructions_updated", folderId: "f", text: (cmd as { text: string }).text.trim() }));
    expect(await app.sidebarActions.loadFolderInstructions("f")).toBe("Be brief.");
    expect(await app.sidebarActions.setFolderInstructions("f", " Be kind. ")).toBe("Be kind.");
  });

  test("multi-select pin: all pinned → unpin all, else pin all, one pin_sidebar_items", async () => {
    const { app, daemon } = await ready();
    daemon.on("pin_sidebar_items", (cmd, d) => {
      const pins = (cmd as { pins: { item: { type: string; id: string }; pinned: boolean }[] }).pins;
      d.push({
        type: "sidebar_state_patched",
        conversations: pins.filter((p) => p.item.type === "conversation").map((p, i) => summary(p.item.id, { pinned: p.pinned, sortOrder: i, ...(p.item.id === "c" ? { folderId: "f" } : {}) })),
        folders: pins.filter((p) => p.item.type === "folder").map((p) => folder(p.item.id, { pinned: p.pinned })),
      });
    });
    expect(await app.sidebarActions.pinItems(["c:a", "f:f"])).toBe(true);
    const cmd = daemon.received.find((c) => c.type === "pin_sidebar_items") as unknown as { pins: { pinned: boolean }[] };
    expect(cmd.pins.every((p) => p.pinned)).toBe(true);
    expect(app.sidebar.folders.value.get("f")?.pinned).toBe(true);
  });
});

describe("sidebar-wide", () => {
  test("direct deletion clears the saved chat and its queue shadow before offline relaunch", async () => {
    const { app, daemon, bridge } = await ready();
    daemon.on("load_conversation", () => {});
    app.openConversation("a");
    await app.flush();
    expect(JSON.parse(bridge.storage.get("ui")!).openConvId).toBe("a");
    for (const convId of ["a", "b"]) {
      app.sidebar.addOptimisticQueue({ id: `q-${convId}`, convId, text: "draft", timing: "message-end", source: "daemon", createdAt: 1 });
    }
    daemon.push({ type: "conversation_deleted", convId: "a" });
    await until(() => !app.ui.openConvId.peek());
    await app.persist.flush();
    const restored = new App(bridge);
    try {
      await restored.hydrate();
      expect(restored.ui.openConvId.peek()).toBeNull();
      expect(app.sidebar.queue.peek().map((q) => q.id)).toEqual(["q-b"]);
    } finally {
      restored.dispose();
    }
  });

  test("a delete followed by a restore in one batch still clears the deleted item from selection", async () => {
    const { app, daemon } = await ready();
    app.sidebarActions.startSelection("c:a");
    app.sidebarActions.toggleSelected("c:b");
    daemon.push(
      { type: "conversation_deleted", convId: "a" },
      { type: "conversations_list", conversations: [summary("a", { title: "restored" }), summary("b")], folders: [] },
    );
    await until(() => app.sidebar.authConversations.peek().get("a")?.title === "restored");
    expect([...app.sidebarActions.selection.peek()!]).toEqual(["c:b"]);
  });

  test("a deleted and restored item does not silently rejoin a bulk selection", async () => {
    const { app, daemon } = await ready();
    app.sidebarActions.startSelection("c:a");
    app.sidebarActions.toggleSelected("c:b");
    app.sidebarActions.toggleSelected("f:f");
    daemon.push({ type: "sidebar_state_patched", removedConversationIds: ["a"], removedFolderIds: ["f"] });
    await until(() => !app.sidebar.folders.peek().has("f"));
    daemon.push({ type: "conversations_list", conversations: [summary("a"), summary("b")], folders: [folder("f")] });
    await until(() => app.sidebar.folders.peek().has("f"));
    expect([...app.sidebarActions.selection.peek()!]).toEqual(["c:b"]);
  });

  test("search and a refused optimistic delete preserve bulk selection", async () => {
    const { app } = await ready();
    app.sidebarActions.startSelection("c:a");
    app.sidebar.search.value = "chat b";
    const result = app.sidebarActions.deleteConversations(["a"]);
    expect(app.sidebar.conversations.peek().has("a")).toBe(false);
    expect(app.sidebarActions.selection.peek()?.has("c:a")).toBe(true);
    expect(await result).toBe(false);
    app.sidebar.search.value = "";
    expect(app.sidebarActions.selection.peek()?.has("c:a")).toBe(true);
  });

  test("the open conversation disappearing from the daemon deselects it (PAR-080)", async () => {
    const { app, daemon } = await ready();
    daemon.on("load_conversation", () => {});
    app.openConversation("b");
    daemon.push({ type: "sidebar_state_patched", removedConversationIds: ["b"] });
    await until(() => app.ui.openConvId.value === null);
  });

  test("a cold-start selection that no longer exists is dropped after the first list (PAR-045)", async () => {
    const bridge = new FakeBridge();
    bridge.storage.set("ui", JSON.stringify({ page: "chat", openConvId: "gone", anchors: {}, expanded: [] }));
    await bridge.start();
    const daemon = new FakeDaemon(bridge);
    app = new App(bridge);
    await app.hydrate();
    daemon.on("load_conversation", () => {});
    daemon.on("ping", (cmd, d) => { d.reply(cmd, { type: "pong" }); d.push({ type: "conversations_list", conversations: [summary("a")], folders: [] }); });
    expect(app.ui.openConvId.value).toBe("gone");
    app.start();
    await until(() => app!.sidebar.loaded.value);
    await until(() => app!.ui.openConvId.value === null);
  });

  test("a slow deep link cannot override a later sidebar selection", async () => {
    const { app, daemon } = await ready();
    daemon.on("list_conversations", () => {});
    const pending = app.sidebarActions.openDeepLink("later");
    await until(() => daemon.types().includes("list_conversations"));
    app.openConversation("b");
    daemon.reply(daemon.received.find((c) => c.type === "list_conversations")!, {
      type: "conversations_list", conversations: [summary("b"), summary("later")], folders: [],
    });
    await pending;
    expect(app.ui.openConvId.peek()).toBe("b");
  });

  test("a pending notification cannot take over a draft opened while its row was missing", async () => {
    const { app, daemon } = await ready();
    app.ops.routeTap({ convId: "later" });
    app.openConversation(null, { folderId: "f" });
    daemon.push({ type: "conversation_updated", summary: summary("later") });
    await until(() => app.sidebar.conversations.peek().has("later"));
    expect(app.ui.openConvId.peek()).toBeNull();
    expect(app.ui.newChatFolderId.peek()).toBe("f");
  });

  test("a newer notification wins even if the earlier tap has already queued its open", async () => {
    const { app } = await ready();
    app.ops.routeTap({ convId: "later" });
    app.handleEvent({ type: "conversation_updated", summary: summary("later") });
    app.ops.routeTap({ convId: "b" });
    await Promise.resolve();
    expect(app.ui.openConvId.peek()).toBe("b");
  });

  test("deep link to an unknown id refreshes first, then explains (PAR-011)", async () => {
    const { app, daemon } = await ready();
    app.openURL("exocortex://conversation/nope");
    await until(() => lastToast(app) === "This conversation is not available on the connected daemon.");
    expect(daemon.types()).toContain("list_conversations");
    expect(app.ui.openConvId.value).toBe(null);
  });

  test("the daemon owns the order: sending, streaming, unread and new messages never move a chat (PAR-076)", async () => {
    const { app, daemon } = await ready([summary("p", { sortOrder: -5, pinned: true }), summary("a", { sortOrder: 0 }), summary("b", { sortOrder: 1 }), summary("c", { sortOrder: 2, folderId: "f" })]);
    daemon.on("load_conversation", () => {});
    daemon.on("send_message", () => {});
    const order = () => app.sidebar.rows.value.filter((r) => r.kind === "conv" || r.kind === "folder").map((r) => r.key);
    const before = order();
    expect(before).toEqual(["c:p", "c:a", "c:b", "f:f"]);
    app.openConversation("b");
    void app.sendMessage("b", "hi");
    expect(app.sidebar.conversations.value.get("b")!.sortOrder).toBe(1);
    expect(order()).toEqual(before);
    // Activity from the daemon (a message, streaming, unread) carries its order unchanged: nothing moves.
    const sum = (id: string, extra: object) => ({ ...app.sidebar.conversations.value.get(id)!, ...extra });
    daemon.push({ type: "conversation_updated", summary: sum("b", { streaming: true, messageCount: 9, updatedAt: Date.now() }) } as never);
    daemon.push({ type: "conversation_updated", summary: sum("c", { unread: true, updatedAt: Date.now() + 1 }) } as never);
    await until(() => app.sidebar.conversations.value.get("b")!.streaming === true);
    expect(order()).toEqual(before);
    // A reorder from the daemon is applied as given; the pinned chat keeps its place.
    daemon.push({ type: "sidebar_items_reordered", updates: [{ item: { type: "conversation", id: "b" }, sortOrder: -1 }] } as never);
    await until(() => app.sidebar.conversations.value.get("b")!.sortOrder === -1);
    expect(order()).toEqual(["c:p", "c:b", "c:a", "f:f"]);
    await app.client.stop?.();
  });

  test("Next unread reaches a chat with a red count even when a wait takes priority over the dot", async () => {
    const { app } = await ready([
      summary("muted", { unread: true, notificationsMuted: true, sortOrder: 1 }),
      summary("waiting", { unread: true, unreadCount: 2, streaming: true, providerWaiting: true, sortOrder: 2 }),
    ], []);
    expect(app.sidebar.totals.peek().messages).toBe(2);
    expect(app.sidebarActions.nextAttention()).toBe("waiting");
  });

  test("next attention wraps around in sidebar order (PAR-084)", async () => {
    const { app } = await ready([summary("a", { sortOrder: 0, unread: true }), summary("b", { sortOrder: 1 }), summary("c", { sortOrder: 2, streaming: true })], []);
    expect(app.sidebarActions.nextAttention()).toBe("a");
    app.ui.openConvId.value = "a";
    expect(app.sidebarActions.nextAttention()).toBe("c");
    app.ui.openConvId.value = "c";
    expect(app.sidebarActions.nextAttention()).toBe("a");
  });
});
