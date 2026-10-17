import { describe, expect, test } from "bun:test";
import type { FolderSummary, QueuedMessageInfo } from "../src/daemon/types";
import { conversationActivity, SidebarStore } from "../src/state/sidebar";
import { summary } from "./fake-daemon";

const folder = (id: string, extra: Partial<FolderSummary> = {}): FolderSummary => ({ id, name: id, parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 0, ...extra });
const q = (convId: string, extra: Partial<QueuedMessageInfo> = {}): QueuedMessageInfo => ({ id: `q-${convId}`, convId, text: "x", timing: "message-end", source: "daemon", createdAt: 1, ...extra });

describe("activity (TUI semantics)", () => {
  test("streaming > warning > unread; providerWaiting is a warning; muted notifications hide unread", () => {
    expect(conversationActivity(summary("a", { streaming: true }), [], false).kind).toBe("streaming");
    expect(conversationActivity(summary("a", { streaming: true, providerWaiting: true }), [], false).kind).toBe("warning");
    expect(conversationActivity(summary("a", { unread: true }), [], false).kind).toBe("unread");
    expect(conversationActivity(summary("a", { unread: true, notificationsMuted: true }), [], false).kind).toBe(null);
    expect(conversationActivity(summary("a", { unread: true }), [q("a", { source: "global-idle" })], false).kind).toBe("warning");
    expect(conversationActivity(summary("a"), [], true).kind).toBe("streaming");
  });

  test("chrono sleep while streaming is a warning, not streaming; badges count tasks", () => {
    const tasks = [
      { id: "1", kind: "chrono" as const, title: "s", startedAt: 1, chronoMode: "sleep" as const },
      { id: "2", kind: "chrono" as const, title: "w", startedAt: 1, chronoMode: "wake" as const },
      { id: "3", kind: "background" as const, title: "b", startedAt: 1, toolName: "Agent" },
    ];
    const a = conversationActivity(summary("a", { streaming: true, tasks, subagentCount: 2, backgroundTaskCount: 3 }), [], false);
    expect(a.kind).toBe("warning");
    expect(a.agents).toBe(3);
    expect(a.commands).toBe(2);
    expect(a.chrono).toBe(1);
  });
});

describe("SidebarStore", () => {
  test("tree: pinned first, folders nest, expanded folders show children; aggregates bubble up", () => {
    const s = new SidebarStore();
    s.replaceAll([
      summary("root1", { sortOrder: 2 }),
      summary("pin", { pinned: true, sortOrder: 9 }),
      summary("inner", { folderId: "f2", streaming: true }),
      summary("inner2", { folderId: "f2", unread: true }),
    ], [folder("f1", { sortOrder: 1 }), folder("f2", { parentId: "f1" })]);
    expect(s.rows.value.map((r) => r.key)).toEqual(["h:pinned", "c:pin", "d:root", "f:f1", "c:root1"]);
    s.toggleFolder("f1");
    s.toggleFolder("f2");
    expect(s.rows.value.map((r) => r.key)).toEqual(["h:pinned", "c:pin", "d:root", "f:f1", "f:f2", "c:inner", "c:inner2", "c:root1"]);
    expect(s.folderActivity.value.get("f1")).toEqual({ count: 2, streaming: 1, warning: false, unread: 1 });
  });

  test("sidebar_state_patched upserts/removes; reordered patches sortOrder; identical lists keep identity", () => {
    const s = new SidebarStore();
    s.replaceAll([summary("a"), summary("b", { sortOrder: 1 })], [folder("f")]);
    const before = s.conversations.value;
    s.apply({ type: "conversations_list", conversations: [summary("a"), summary("b", { sortOrder: 1 })], folders: [folder("f")] });
    expect(s.conversations.value).toBe(before);
    s.apply({ type: "sidebar_state_patched", conversations: [summary("c")], removedConversationIds: ["a"], removedFolderIds: ["f"] });
    expect([...s.conversations.value.keys()].sort()).toEqual(["b", "c"]);
    expect(s.folders.value.size).toBe(0);
    s.apply({ type: "sidebar_items_reordered", updates: [{ item: { type: "conversation", id: "b" }, sortOrder: -5 }] });
    expect(s.conversations.value.get("b")?.sortOrder).toBe(-5);
  });

  test("search matches titles, newest first", () => {
    const s = new SidebarStore();
    s.replaceAll([summary("a", { title: "Whale facts", updatedAt: 1 }), summary("b", { title: "whale songs", updatedAt: 5 }), summary("c", { title: "krill" })], []);
    s.search.value = "WHALE";
    expect(s.rows.value.map((r) => r.key)).toEqual(["h:search", "c:b", "c:a"]);
  });

  test("queue_updated keeps unsettled optimistic shadows only", () => {
    const s = new SidebarStore();
    s.addOptimisticQueue(q("a", { id: "x" }));
    s.addOptimisticQueue(q("a", { id: "y" }));
    s.apply({ type: "queue_updated", messages: [q("a", { id: "x" })], settledQueueIds: ["x"] });
    expect(s.queue.value.map((m) => m.id)).toEqual(["x", "y"]);
    s.apply({ type: "queue_updated", messages: [], settledQueueIds: ["y"] });
    expect(s.queue.value).toEqual([]);
  });
});
