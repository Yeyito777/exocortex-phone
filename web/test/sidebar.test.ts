import { describe, expect, test } from "bun:test";
import type { ConversationTaskSummary, FolderSummary, QueuedMessageInfo } from "../src/daemon/types";
import { conversationActivity, SidebarStore } from "../src/state/sidebar";
import { displayTitle, folderIndicator, MARKS, pinnedSortOrder, projectMove, searchTitle, toggleMark } from "../src/state/sidebar-model";
import { PendingEdits } from "../src/state/sidebar-pending";
import { summary } from "./fake-daemon";

const folder = (id: string, extra: Partial<FolderSummary> = {}): FolderSummary => ({ id, name: id, parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 0, ...extra });
const q = (convId: string, extra: Partial<QueuedMessageInfo> = {}): QueuedMessageInfo => ({ id: `q-${convId}`, convId, text: "x", timing: "message-end", source: "daemon", createdAt: 1, ...extra });
const task = (extra: Partial<ConversationTaskSummary>): ConversationTaskSummary => ({ id: "t", kind: "chrono", title: "t", startedAt: 1000, ...extra });
const LONG = 6 * 60_000;

describe("activity (TUI activityindicator.ts / render.ts semantics)", () => {
  test("streaming > warning > unread; providerWaiting is a warning; muted hides unread", () => {
    expect(conversationActivity(summary("a", { streaming: true }), [], false).kind).toBe("streaming");
    expect(conversationActivity(summary("a", { streaming: true, providerWaiting: true }), [], false).kind).toBe("warning");
    expect(conversationActivity(summary("a", { unread: true }), [], false).kind).toBe("unread");
    expect(conversationActivity(summary("a", { unread: true, notificationsMuted: true }), [], false).kind).toBe(null);
    expect(conversationActivity(summary("a", { unread: true, muted: true }), [], false).kind).toBe(null);
    expect(conversationActivity(summary("a", { unread: true }), [], false, true).kind).toBe(null); // muted ancestor folder
    expect(conversationActivity(summary("a", { unread: true }), [q("a", { source: "global-idle" })], false).kind).toBe("warning");
    expect(conversationActivity(summary("a"), [], true).kind).toBe("streaming");
    // Unread is suppressed while there is model work (incl. a local optimistic send).
    expect(conversationActivity(summary("a", { unread: true }), [], true).kind).toBe("streaming");
  });

  test("only a long chrono sleep inside a streaming turn is a warning; short ones still stream", () => {
    const long = task({ id: "chrono:sleep:1", chronoMode: "sleep", dueAt: 1000 + LONG });
    const short = task({ id: "chrono:sleep:2", chronoMode: "sleep", dueAt: 1000 + 60_000 });
    expect(conversationActivity(summary("a", { streaming: true, tasks: [long] }), [], false).kind).toBe("warning");
    expect(conversationActivity(summary("a", { streaming: true, tasks: [short] }), [], false).kind).toBe("streaming");
    // A durable sleep (not streaming) is model work: warning, and unread stays hidden.
    expect(conversationActivity(summary("a", { unread: true, tasks: [short] }), [], false).kind).toBe("warning");
    // A wait counts as the turn's own sleep only with a chrono:wait: id.
    expect(conversationActivity(summary("a", { unread: true, tasks: [task({ id: "other", chronoMode: "wait" })] }), [], false).kind).toBe("unread");
    expect(conversationActivity(summary("a", { tasks: [task({ id: "chrono:wait:9", chronoMode: "wait" })] }), [], false).kind).toBe("warning");
  });

  test("badges: ◆ subagents + Agent/Workflow tasks, $ other commands, ◷ chrono except sleep/wait", () => {
    const tasks = [
      task({ id: "1", chronoMode: "sleep" }),
      task({ id: "2", chronoMode: "wake" }),
      task({ id: "w", chronoMode: "wait" }),
      task({ id: "3", kind: "background", toolName: "Agent" }),
      task({ id: "4", kind: "background", toolName: "Workflow" }),
    ];
    const a = conversationActivity(summary("a", { tasks, subagentCount: 2, backgroundTaskCount: 3 }), [], false);
    expect(a).toMatchObject({ agents: 4, commands: 1, chrono: 1 });
  });
});

describe("titles & marks", () => {
  test("first line, mark stripped for display, Untitled chat when blank", () => {
    expect(displayTitle({ title: "🔥 Fix the build\nmore" })).toBe("Fix the build");
    expect(displayTitle({ title: "  " })).toBe("Untitled chat");
    // The daemon's placeholder while it names a new conversation shows as pending (TUI c0e3d87f).
    expect(displayTitle({ title: "pending" })).toBe("pending");
    // Search keeps marks on ASCII-led titles and strips them from emoji-led ones.
    expect(searchTitle({ title: "🐛 crash" })).toBe("crash");
    expect(searchTitle({ title: "a 🐛 crash" })).toBe("a 🐛 crash");
  });

  test("toggleMark sets, swaps and toggles off", () => {
    expect(toggleMark("hello", "🔥")).toBe("🔥 hello");
    expect(toggleMark("🔥 hello", "🐛")).toBe("🐛 hello");
    expect(toggleMark("🔥 hello", "🔥")).toBe("hello");
    expect(toggleMark("🔥 hello", null)).toBe("hello");
    expect(MARKS).toHaveLength(9);
  });
});

describe("placement (daemon moveSidebarItems mirrored)", () => {
  const maps = (convs: ReturnType<typeof summary>[], folders: FolderSummary[] = []) => ({
    conversations: new Map(convs.map((c) => [c.id, c])),
    folders: new Map(folders.map((f) => [f.id, f])),
  });

  test("moving into a folder unpins and goes to the top of its unpinned section", () => {
    const m = maps([summary("a", { pinned: true, sortOrder: 3 }), summary("b", { folderId: "f", sortOrder: -2 }), summary("c", { folderId: "f", pinned: true, sortOrder: 0 })], [folder("f")]);
    const p = projectMove(m, [{ type: "conversation", id: "a" }], "f", undefined);
    expect(p?.get("c:a")).toEqual({ parentId: "f", pinned: false, sortOrder: -4 });
  });

  test("a reorder lands at the midpoint between neighbours of the same pinned group", () => {
    const m = maps([summary("a", { sortOrder: 0 }), summary("b", { sortOrder: 10 }), summary("c", { sortOrder: 20 })]);
    const p = projectMove(m, [{ type: "conversation", id: "c" }], null, { type: "conversation", id: "b" }, { preservePinned: true });
    expect(p?.get("c:c")).toEqual({ parentId: null, pinned: false, sortOrder: 5 });
    const bottom = projectMove(m, [{ type: "conversation", id: "a" }], null, undefined, { preservePinned: true, placement: "bottom" });
    expect(bottom?.get("c:a")?.sortOrder).toBe(21);
  });

  test("a folder never moves into itself or below itself", () => {
    const m = maps([], [folder("f"), folder("g", { parentId: "f" })]);
    expect(projectMove(m, [{ type: "folder", id: "f" }], "g", undefined)).toBeNull();
    expect(projectMove(m, [{ type: "folder", id: "g" }], null, undefined)?.get("f:g")?.parentId).toBe(null);
  });

  test("pin → bottom of the pinned section; unpin → top of the unpinned one", () => {
    const m = maps([summary("p1", { pinned: true, sortOrder: 4 }), summary("u1", { sortOrder: -3 }), summary("x", { sortOrder: 7 })]);
    expect(pinnedSortOrder(m, { type: "conversation", id: "x" }, true)).toBe(5);
    expect(pinnedSortOrder(m, { type: "conversation", id: "p1" }, false)).toBe(-4);
  });
});

describe("pending edits", () => {
  test("overlay until shown, then settles; TTL drops an unanswered edit", () => {
    let now = 0;
    const p = new PendingEdits(() => now);
    const convs = new Map([["a", summary("a")]]);
    const edit = p.add({ label: "a", expected: new Map([["c:a", { pinned: true, sortOrder: 0 }]]) });
    expect(p.overlay(convs, new Map()).conversations.get("a")?.pinned).toBe(true);
    // An unrelated authoritative list (still unpinned) does not flicker it back.
    p.observeState(convs, new Map());
    expect(p.overlay(convs, new Map()).conversations.get("a")?.pinned).toBe(true);
    const pinned = new Map([["a", summary("a", { pinned: true })]]);
    p.observeState(pinned, new Map());
    expect(edit.acknowledged).toBe(true);
    expect(p.overlay(pinned, new Map()).conversations).toBe(pinned);
    p.add({ label: "a", expected: new Map([["c:a", { marked: true }]]) });
    now = 11_000;
    expect(p.overlay(convs, new Map()).conversations).toBe(convs);
  });

  test("removed items disappear from the displayed maps", () => {
    const p = new PendingEdits();
    const convs = new Map([["a", summary("a")], ["b", summary("b")]]);
    p.add({ label: "a", expected: new Map([["c:a", { removed: true }]]) });
    expect([...p.overlay(convs, new Map()).conversations.keys()]).toEqual(["b"]);
  });
});

describe("SidebarStore", () => {
  test("tree: pinned header, nested dividers, expanded folders; aggregates bubble up", () => {
    const s = new SidebarStore();
    s.replaceAll([
      summary("root1", { sortOrder: 2 }),
      summary("pin", { pinned: true, sortOrder: 9 }),
      summary("inner", { folderId: "f2", streaming: true, subagentCount: 2 }),
      summary("inner2", { folderId: "f2", unread: true }),
      summary("pinnedInner", { folderId: "f1", pinned: true }),
    ], [folder("f1", { sortOrder: 1 }), folder("f2", { parentId: "f1" })]);
    expect(s.rows.value.map((r) => r.key)).toEqual(["h:pinned", "c:pin", "d:root", "f:f1", "c:root1"]);
    s.toggleFolder("f1");
    s.toggleFolder("f2");
    expect(s.rows.value.map((r) => r.key)).toEqual(["h:pinned", "c:pin", "d:root", "f:f1", "c:pinnedInner", "d:f1", "f:f2", "c:inner", "c:inner2", "c:root1"]);
    expect(s.folderActivity.value.get("f1")).toMatchObject({ count: 3, streaming: 1, warning: false, unread: 1, agents: 2 });
  });

  test("folder indicator: accent count > warning > unread unless muted; providerWaiting is not aggregated as a warning", () => {
    const s = new SidebarStore();
    s.replaceAll([summary("w", { folderId: "f", streaming: true, providerWaiting: true }), summary("u", { folderId: "f", unread: true })], [folder("f", { muted: true })]);
    const a = s.folderActivity.value.get("f")!;
    expect(a.warning).toBe(false);
    expect(folderIndicator(a, true)).toEqual({ kind: "streaming", count: 1 });
    expect(folderIndicator({ ...a, streaming: 0 }, true)).toBeNull();
    // The conversation inside a muted folder is effectively muted.
    expect(s.activity.value.get("u")?.kind).toBe(null);
    s.apply({ type: "sidebar_state_patched", folders: [folder("f")], removedConversationIds: ["w"] });
    expect(folderIndicator(s.folderActivity.value.get("f"), false)).toEqual({ kind: "unread" });
  });

  test("muted descendants do not light up a collapsed parent in Messages or Work", () => {
    const s = new SidebarStore();
    s.replaceAll([
      summary("a", { folderId: "parent", unread: true, muted: true }),
      summary("b", { folderId: "parent", unread: true, notificationsMuted: true }),
      summary("c", { folderId: "child", unread: true, unreadCount: 3 }),
    ], [folder("parent"), folder("child", { parentId: "parent", muted: true })]);
    const parent = () => s.folderActivity.peek().get("parent")!;
    expect(parent().unread).toBe(0);
    expect(folderIndicator(parent(), false)).toBeNull();
    s.patch("a", { muted: false });
    expect(parent()).toMatchObject({ unread: 1, unreadMessages: 1 });
    s.patch("a", { muted: true });
    expect(parent().unread).toBe(0);
    s.apply({ type: "sidebar_state_patched", folders: [folder("child", { parentId: "parent" })] });
    expect(parent()).toMatchObject({ unread: 1, unreadMessages: 3 });
  });

  test("unread counts (TUI 1a9c2694): unread alone is 1, muted adds none, folders and the app badge sum unmuted ones", () => {
    const s = new SidebarStore();
    s.replaceAll([
      summary("one", { folderId: "f", unread: true }),
      summary("many", { folderId: "f", unread: true, unreadCount: 7, streaming: true }),
      summary("read", { folderId: "f", unreadCount: 4 }),
      summary("mutedConv", { folderId: "f", unread: true, unreadCount: 3, muted: true }),
      summary("policy", { folderId: "f", unread: true, unreadCount: 2, notificationsMuted: true }),
      summary("inMuted", { folderId: "m", unread: true, unreadCount: 5 }),
      summary("top", { unread: true, unreadCount: 120 }),
    ], [folder("f"), folder("m", { muted: true }), folder("child", { parentId: "m" })]);
    const msgs = (id: string) => s.activity.value.get(id)?.messages;
    expect([msgs("one"), msgs("many"), msgs("read"), msgs("mutedConv"), msgs("policy"), msgs("inMuted"), msgs("top")]).toEqual([1, 7, 0, 0, 0, 0, 120]);
    // Model work hides the unread dot, not the count.
    expect(s.activity.value.get("many")?.kind).toBe("streaming");
    expect(s.folderActivity.value.get("f")?.unreadMessages).toBe(8);
    expect(s.folderActivity.value.get("m")?.unreadMessages).toBe(0);
    expect(s.totals.value.messages).toBe(128);
  });

  test("live updates retain layout, search and unrelated activity, placement and titles invalidate them", () => {
    const s = new SidebarStore();
    const chats = Array.from({ length: 1200 }, (_, i) => summary(String(i), { sortOrder: 1200 - i }));
    s.replaceAll(chats, []);
    const tree = s.children.value, layout = s.rows.value, counts = s.activity.value;
    s.patch("1", { messageCount: 4, updatedAt: 5 });
    expect(s.rows.value).toBe(layout);
    expect(s.activity.value).toBe(counts);
    s.search.value = "chat";
    const hits = s.rows.value;
    expect(hits).toHaveLength(501);
    expect(s.searchCount.value).toBe(1200);
    expect(hits[1]?.key).toBe("c:1199");
    s.patch("1", { streaming: true, unread: true });
    expect(s.rows.value).toBe(hits);
    expect(s.activity.value.get("1")?.kind).toBe("streaming");
    expect(s.activity.value.get("2")).toBe(counts.get("2"));
    expect(counts.get("1")?.kind).toBeNull();
    s.replaceAll(chats, []);
    expect(s.rows.value).toBe(hits);
    expect(s.totals.value.streaming).toBe(0);
    s.patch("1199", { title: "other" });
    expect(s.children.value).toBe(tree);
    expect(s.searchCount.value).toBe(1199);
    expect(s.rows.value[1]?.key).toBe("c:1198");
    s.patch("1", { pinned: true });
    expect(s.rows.value[1]?.key).toBe("c:1");
    s.search.value = "";
    expect(s.rows.value.slice(0, 3).map((r) => r.key)).toEqual(["h:pinned", "c:1", "d:root"]);
  });

  test("activity deltas preserve siblings, previous snapshots and nested counts across batched changes", () => {
    const s = new SidebarStore();
    s.replaceAll([
      summary("a", { folderId: "child", unread: true, unreadCount: 5 }),
      summary("b", { folderId: "child", unread: true }),
    ], [folder("root"), folder("child", { parentId: "root" }), folder("other", { muted: true })]);
    const first = s.folderActivity.value;
    const initialTotals = s.totals.value;
    s.queue.value = [q("a", { source: "global-idle" }), q("b", { source: "global-idle" })];
    expect(s.folderActivity.value.get("root")?.warning).toBe(true);
    s.queue.value = [q("b", { source: "global-idle" })];
    s.localStreaming.value = "a";
    s.patch("a", { unreadCount: 3 });
    s.patch("a", { subagentCount: 2, unreadCount: 2 });
    const during = s.folderActivity.value;
    expect(during.get("root")).toMatchObject({ streaming: 1, warning: true, unread: 1, agents: 2, unreadMessages: 3 });
    expect(during.get("other")).toBe(first.get("other"));
    expect(first.get("root")).toMatchObject({ streaming: 0, warning: false, unread: 2, agents: 0, unreadMessages: 6 });
    expect(initialTotals).toEqual({ streaming: 0, unread: 2, messages: 6 });
    s.localStreaming.value = "b";
    s.queue.value = [];
    s.patch("a", { folderId: "other" });
    expect(s.folderActivity.value.get("child")).toMatchObject({ streaming: 1, warning: false, count: 1, agents: 0, unreadMessages: 1 });
    expect(s.folderActivity.value.get("other")).toMatchObject({ count: 1, agents: 2, unreadMessages: 0 });
    expect(s.totals.value).toEqual({ streaming: 1, unread: 0, messages: 1 });
    s.apply({ type: "sidebar_state_patched", removedConversationIds: ["b"], conversations: [summary("new", { folderId: "child", unread: true })] });
    expect(s.totals.value).toEqual({ streaming: 0, unread: 1, messages: 1 });
    expect(s.folderActivity.value.get("root")).toMatchObject({ count: 1, unread: 1, streaming: 0 });
    s.apply({ type: "sidebar_state_patched", folders: [folder("root", { muted: true })] });
    expect(s.totals.value.messages).toBe(0);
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

  test("search: titles (marks stripped) and folder names across folders, flat, pinned first then sortOrder", () => {
    const s = new SidebarStore();
    s.replaceAll([
      summary("a", { title: "Whale facts", sortOrder: 5 }),
      summary("b", { title: "🐛 whale songs", sortOrder: 1, folderId: "f" }),
      summary("p", { title: "whale pinned", pinned: true, sortOrder: 9 }),
      summary("c", { title: "krill" }),
    ], [folder("f", { name: "Whales", sortOrder: 3 })]);
    s.search.value = "WHALE";
    expect(s.rows.value.map((r) => r.key)).toEqual(["h:search", "c:p", "c:b", "f:f", "c:a"]);
    expect(s.searchCount.value).toBe(4);
    s.search.value = "🐛";
    expect(s.searchCount.value).toBe(0);
  });

  test("an optimistic new chat survives a list that predates it; the daemon's row replaces it", () => {
    const s = new SidebarStore();
    s.replaceAll([summary("a")], []);
    s.addOptimistic(summary("new", { title: "", streaming: true }));
    s.apply({ type: "conversations_list", conversations: [summary("a")], folders: [] });
    expect(s.conversations.value.has("new")).toBe(true);
    expect(s.cacheSnapshot().conversations.map((c) => c.id)).toEqual(["a"]);
    s.apply({ type: "conversations_list", conversations: [summary("a"), summary("new", { title: "Real" })], folders: [] });
    s.apply({ type: "conversations_list", conversations: [summary("a")], folders: [] });
    expect(s.conversations.value.has("new")).toBe(false);
  });

  test("a pending new chat cannot inflate the offline folder count", () => {
    const s = new SidebarStore();
    s.replaceAll([summary("existing", { folderId: "f", unread: true })], [folder("f")]);
    s.addOptimistic(summary("new", { folderId: "f", streaming: true }));
    expect(s.folderActivity.peek().get("f")?.count).toBe(2);
    expect(new Map(s.cacheSnapshot().folderActivity).get("f")).toMatchObject({ count: 1, unreadMessages: 1 });
  });

  test("pending edits are projected over fresh authoritative data and kept out of the cache", () => {
    const s = new SidebarStore();
    s.replaceAll([summary("a"), summary("b")], []);
    s.pending.add({ label: "a", expected: new Map([["c:a", { pinned: true, sortOrder: 0 }]]) });
    s.refreshPending();
    s.apply({ type: "conversation_updated", summary: summary("a", { messageCount: 9 }) });
    expect(s.conversations.value.get("a")).toMatchObject({ pinned: true, messageCount: 9 });
    expect(s.cacheSnapshot().conversations.find((c) => c.id === "a")?.pinned).toBe(false);
    s.apply({ type: "sidebar_state_patched", conversations: [summary("a", { pinned: true, messageCount: 9 })] });
    expect(s.pending.size).toBe(0);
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
