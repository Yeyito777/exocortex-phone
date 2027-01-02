/** App-level ops flows on FakeBridge + scripted daemon: notifications, taps, badge, background grace, accounts watch, BTW replay, Chrono, goals, tasks, diagnostics. */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Hello } from "../src/bridge/types";
import type { ConversationSummary, Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { FakeDaemon, summary } from "./fake-daemon";
import { tick, until } from "./helpers";
import "../src/ui/ops/commands";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

const loaded = (convId: string, extra: Record<string, unknown> = {}) => ({
  type: "conversation_loaded", convId, provider: "anthropic", model: "m", effort: "low", fastMode: false,
  entries: [], historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false, contextTokens: null, toolOutputsIncluded: false, ...extra,
}) as Event;

async function ready(opts: { partial?: boolean; convs?: ConversationSummary[]; hello?: Partial<Hello>; seed?: (b: FakeBridge) => void } = {}) {
  const bridge = new FakeBridge(opts.hello ? { hello: opts.hello } : {});
  opts.seed?.(bridge);
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  app = new App(bridge);
  await app.hydrate();
  const convs = opts.convs ?? [summary("c1"), summary("c2", { title: "Other chat" })];
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    if (!(cmd as { updateStatusOnly?: boolean }).updateStatusOnly && !opts.partial) d.push({ type: "conversations_list", conversations: convs, folders: [] } as Event);
  });
  daemon.on("get_history_revisions", (cmd, d) => d.reply(cmd, { type: "history_revisions", revs: {} }));
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded((cmd as { convId: string }).convId)));
  app.start();
  await until(() => app!.client.status.value === "ready" && (opts.partial || app!.sidebar.loaded.value));
  return { bridge, daemon, app };
}

const calls = (b: FakeBridge, method: string) => b.calls.filter((c) => c.method === method).map((c) => c.params as Record<string, any>);

describe("completion notifications (§16)", () => {
  for (const change of [
    "opened", "viewed", "disabled", "muted", "policy", "folder", "deleted", "patched", "missing", "partial", "restored",
    "conversations_list", "conversation_moved",
  ] as const) {
    test(`late snippet after ${change} respects current notification eligibility`, async () => {
      const { app, daemon, bridge } = await ready({ partial: change === "partial" || change === "restored" });
      app.settings.update({ notifyOnComplete: true });
      let peek: { reqId?: string } | undefined;
      daemon.on("load_conversation", (cmd, d) => {
        if (cmd.type !== "load_conversation") return;
        if (cmd.peek) peek = cmd;
        else d.reply(cmd, loaded(cmd.convId));
      });
      const chat = summary("c2", { folderId: "folder" });
      daemon.push(
        { type: "conversation_updated", summary: { ...chat, streaming: true } },
        { type: "conversation_updated", summary: chat, ownerTurnFinished: true },
      );
      await until(() => !!peek);
      switch (change) {
        case "opened":
        case "viewed":
          app.openConversation("c2");
          expect(calls(bridge, "notifications.remove")).toContainEqual({ threadId: "c2" });
          if (change === "viewed") {
            await until(() => app.transcripts.get("c2").current.loaded);
            app.setPage("sidebar");
          }
          break;
        case "disabled": await app.ops.notify.setEnabled(false); break;
        case "muted": daemon.push({ type: "conversation_updated", summary: { ...chat, muted: true } }); break;
        case "policy": daemon.push({ type: "conversation_updated", summary: { ...chat, notificationsMuted: true } }); break;
        case "folder":
          daemon.push({ type: "sidebar_state_patched", folders: [
            { id: "folder", name: "Folder", parentId: null, pinned: false, sortOrder: 0, createdAt: 1, updatedAt: 1, muted: true },
          ] });
          break;
        case "deleted": daemon.push({ type: "conversation_deleted", convId: "c2" }); break;
        case "patched": daemon.push({ type: "sidebar_state_patched", removedConversationIds: ["c2"] }); break;
        case "missing": daemon.push({ type: "conversations_list", conversations: [summary("c1")], folders: [] }); break;
        case "conversations_list":
        case "conversation_moved":
          daemon.push({ type: change, conversations: [summary("c1")], folders: [] }, { type: "conversation_restored", summary: chat });
          break;
        case "partial":
          daemon.push({ type: "conversations_list", conversations: [summary("c1")], folders: [],
            sidebarPartial: { remaining: 1, folderConversationCounts: {} } });
          break;
        case "restored":
          daemon.push({ type: "conversation_deleted", convId: "c2" }, { type: "conversation_updated", summary: chat });
          break;
      }
      daemon.reply(peek!, loaded("c2", { entries: [{ type: "ai", blocks: [{ type: "text", text: "Late preview" }], metadata: null }] }));
      // Drain the previous reply through the client, including its async continuation.
      expect(await app.client.probe()).toBe(true);
      const posts = calls(bridge, "notifications.post");
      if (change === "partial") {
        expect(app.sidebar.loaded.peek()).toBe(false);
        expect(app.sidebar.conversations.peek().has("c2")).toBe(false);
        expect(posts).toMatchObject([{ threadId: "c2", body: "Late preview" }]);
      } else {
        expect(posts).toHaveLength(0);
      }
    });
  }

  test("one bridge burst publishes one sidebar revision and preserves intermediate completions", async () => {
    const { app, bridge, daemon } = await ready();
    app.settings.update({ notifyOnComplete: true });
    const sb = app.sidebar;
    const before = sb.authConversations.peek();
    const revision = sb.structureRev.peek();
    const previousActivity = sb.activity.peek();
    daemon.push(
      { type: "conversation_updated", summary: summary("c2", { streaming: true }) },
      { type: "conversation_updated", summary: summary("c1", { title: "Renamed", unread: true }) },
      { type: "conversation_updated", summary: summary("c2", { streaming: false, title: "Finished" }), ownerTurnFinished: true },
      { type: "conversation_updated", summary: summary("c3", { streaming: true }) },
    );
    await until(() => calls(bridge, "notifications.post").length === 1);
    expect(calls(bridge, "notifications.post")[0]).toMatchObject({ title: "Finished", threadId: "c2" });
    expect(before.size).toBe(2);
    expect(before.get("c1")?.title).toBe("chat c1");
    expect(previousActivity.get("c1")?.messages).toBe(0);
    expect(sb.totals.peek()).toEqual({ streaming: 1, unread: 1, messages: 1 });
    expect(sb.conversations.peek().get("c1")?.title).toBe("Renamed");
    expect(sb.structureRev.peek() - revision).toBe(1);
  });

  test("summary batches stop at a deletion and respect a pending edit's intermediate echo", async () => {
    const { app, daemon } = await ready();
    daemon.on("rename_conversation", (cmd, d) => {
      d.push(
        { type: "conversation_updated", summary: summary("c1", { title: "Confirmed" }) },
        { type: "conversation_updated", summary: summary("c1", { title: "Later" }) },
        { type: "conversation_updated", summary: summary("c2", { title: "Before delete" }) },
        { type: "conversation_deleted", convId: "c2" },
        { type: "conversation_updated", summary: summary("c3") },
        { type: "conversation_updated", summary: summary("c4") },
      );
      d.reply(cmd, { type: "ack" });
    });
    expect(await app.sidebarActions.renameConversation("c1", "Confirmed")).toBe(true);
    expect(app.sidebar.pending.size).toBe(0);
    expect(app.sidebar.conversations.peek().get("c1")?.title).toBe("Later");
    expect([...app.sidebar.conversations.peek().keys()]).toEqual(["c1", "c3", "c4"]);
  });

  test("opt-in asks permission; a notification reads the first line without subscribing or clearing unread", async () => {
    const { app, bridge, daemon } = await ready();
    expect(app.settings.value.value.notifyOnComplete).toBe(false);
    expect(await app.ops.notify.setEnabled(true)).toBe(true);
    expect(calls(bridge, "notifications.request").length).toBe(1);
    expect(app.settings.value.value.notifyOnComplete).toBe(true);
    app.openConversation("c1");
    daemon.on("load_conversation", (cmd, d) => {
      const c = cmd as { convId: string; reqId: string; turns: number };
      d.reply(cmd, loaded(c.convId, c.reqId.startsWith("notif-") ? { entries: [{ type: "user", text: "q" }, { type: "ai", blocks: [{ type: "text", text: "All tests pass.\nDetails…" }], metadata: null }] } : {}));
    });
    daemon.push({ type: "conversation_updated", summary: summary("c2", { title: "Other chat", streaming: true }) } as Event);
    daemon.push({ type: "conversation_updated", summary: summary("c2", { title: "Other chat", streaming: false }), ownerTurnFinished: true } as Event);
    await until(() => calls(bridge, "notifications.post").length === 1);
    const post = calls(bridge, "notifications.post")[0]!;
    expect(post).toMatchObject({ title: "Other chat", body: "All tests pass.", threadId: "c2", data: { convId: "c2" } });
    const load = daemon.received.find((c) => c.type === "load_conversation" && (c as { convId: string }).convId === "c2") as { turns: number };
    expect(load.turns).toBe(1);
    expect(load).toMatchObject({ peek: true });
    expect(daemon.types()).not.toContain("unsubscribe");
    // The snippet load never reaches a transcript store.
    expect(app.transcripts.peek("c2")?.current.loaded ?? false).toBe(false);
  });

  test("muted, on screen, stop reason and the 5 s throttle suppress; background on-screen notifies", async () => {
    const { app, bridge, daemon } = await ready();
    app.settings.update({ notifyOnComplete: true });
    const finish = (id: string, extra: Record<string, unknown> = {}, reason?: string) => {
      daemon.push({ type: "conversation_updated", summary: summary(id, { streaming: true, ...extra }) } as Event);
      daemon.push({ type: "conversation_updated", summary: summary(id, { streaming: false, ...extra }), ownerTurnFinished: true, ...(reason ? { streamStopReason: reason } : {}) } as Event);
    };
    finish("c2", { notificationsMuted: true });
    finish("c2", {}, "user_abort");
    app.openConversation("c1");
    finish("c1");
    await tick(60);
    expect(calls(bridge, "notifications.post").length).toBe(0);
    bridge.emit({ type: "app.state", state: "background" });
    await tick(5);
    finish("c1");
    await until(() => calls(bridge, "notifications.post").length === 1);
    finish("c1");
    await tick(60);
    expect(calls(bridge, "notifications.post").length).toBe(1);
  });

  test("owner chat: quiet work never notifies; his reply and sent messages do, with their text", async () => {
    const chat = { ownerChat: true as const, title: "Paramount" };
    const { app, bridge, daemon } = await ready({ convs: [summary("c1"), summary("c3", chat)] });
    app.settings.update({ notifyOnComplete: true });
    daemon.on("load_conversation", (cmd, d) => {
      const c = cmd as { convId: string; reqId: string };
      d.reply(cmd, loaded(c.convId, c.reqId.startsWith("notif-") ? { entries: [
        { type: "user", text: "when is the tutorial?" },
        { type: "ai", blocks: [{ type: "text", text: "10am in BA 1130." }], metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 1, ownerReply: true } },
        { type: "system", text: "Rent is due Friday.", metadata: { startedAt: 3, endedAt: 3, model: "m", tokens: 0, kind: "sent_message", sent: { route: "phone" } } },
        { type: "user", text: "[chrono wake: x] sweep" },
        { type: "ai", blocks: [{ type: "text", text: "Mail sweep: nothing." }], metadata: { startedAt: 4, endedAt: 5, model: "m", tokens: 1, ownerReply: false } },
      ] } : {}));
    });
    // A quiet chain settling: nothing.
    daemon.push({ type: "conversation_updated", summary: summary("c3", { ...chat, streaming: true }) } as Event);
    daemon.push({ type: "conversation_updated", summary: summary("c3", { ...chat, streaming: false }) } as Event);
    await tick(60);
    expect(calls(bridge, "notifications.post").length).toBe(0);
    // His reply, while a queued quiet turn carries the chain on: at once, with the reply's line.
    daemon.push({ type: "conversation_updated", summary: summary("c3", { ...chat, streaming: true }), ownerReply: true } as Event);
    await until(() => calls(bridge, "notifications.post").length === 1);
    expect(calls(bridge, "notifications.post")[0]).toMatchObject({ title: "Paramount", body: "10am in BA 1130.", threadId: "c3" });
    // The chain's end after it: no second ping in the chat view.
    daemon.push({ type: "conversation_updated", summary: summary("c3", { ...chat, streaming: false }), ownerTurnFinished: true } as Event);
    await tick(60);
    expect(calls(bridge, "notifications.post").length).toBe(1);
    // A sent message (past the 5 s throttle): its own text.
    await tick(5100);
    daemon.push({ type: "conversation_updated", summary: summary("c3", chat), ownerMessage: true } as Event);
    await until(() => calls(bridge, "notifications.post").length === 2, 3000);
    expect(calls(bridge, "notifications.post")[1]).toMatchObject({ body: "Rent is due Friday." });
  }, 12000);

  test("taps open the chat as soon as it exists (cold launch + later sidebar)", async () => {
    const convs = [summary("c1"), summary("c2", { title: "Other chat" })];
    const { app } = await ready({ convs, hello: { launch: { notificationTap: { id: "n1", threadId: "c2", data: { convId: "c2" } } } } });
    await until(() => app.ui.openConvId.value === "c2" && app.ui.page.value === "chat");
    app.ops.routeTap({ convId: "c9" });
    expect(app.ui.openConvId.value).toBe("c2");
    // The daemon now has c9: later lists include it (a list without the open chat deselects it, PAR-080).
    convs.push(summary("c9"));
    app.client.send({ type: "ping" });
    app.handleEvent({ type: "conversation_updated", summary: summary("c9") } as Event);
    await until(() => app.ui.openConvId.value === "c9");
  });

  test("background sends the current unread badge before timers can suspend", async () => {
    const { app, bridge } = await ready({ convs: [summary("c1", { unread: true, unreadCount: 4 })] });
    const badges = () => calls(bridge, "notifications.setBadge").map((p) => p.count);
    await until(() => badges().length > 0);
    expect(badges()).toEqual([4]);
    app.handleEvent({ type: "conversation_updated", summary: summary("c1") });
    bridge.emit({ type: "app.state", state: "background" });
    await Promise.resolve();
    expect(app.appState.peek()).toBe("background");
    expect(badges()).toEqual([4, 0]);
    app.handleEvent({ type: "conversation_updated", summary: summary("c2", { unread: true, unreadCount: 2 }) });
    app.handleEvent({ type: "conversation_updated", summary: summary("c3", { unread: true, muted: true }) });
    expect(badges()).toEqual([4, 0, 2]);
  });

  test("badge counts unread non-muted chats; background grace while streaming", async () => {
    const { app, bridge, daemon } = await ready({ convs: [summary("c1", { unread: true }), summary("c2", { unread: true, notificationsMuted: true }), summary("c3")] });
    await until(() => calls(bridge, "notifications.setBadge").length > 0, 2000);
    expect(calls(bridge, "notifications.setBadge").at(-1)).toEqual({ count: 1 });
    app.settings.update({ notifyOnComplete: true });
    daemon.push({ type: "conversation_updated", summary: summary("c3", { streaming: true }) } as Event);
    await until(() => calls(bridge, "shell.setBackgroundWork").some((p) => p.active === true));
    daemon.push({ type: "conversation_updated", summary: summary("c3", { streaming: false }) } as Event);
    await until(() => calls(bridge, "shell.setBackgroundWork").at(-1)?.active === false);
  });

  test("push.register is feature-detected and the token is stored", async () => {
    const { app, bridge } = await ready();
    bridge.handlers["push.register"] = () => { bridge.emit({ type: "push.token", token: "abc", environment: "development" }); return null; };
    await app.ops.notify.setEnabled(true);
    await until(() => app.ops.notify.push.token.value?.token === "abc");
    await app.persist.flush();
    expect(JSON.parse(bridge.storage.get("push/token")!)).toMatchObject({ token: "abc" });
  });
});

describe("accounts watch lifecycle (PAR-288)", () => {
  const snap = (enabled: boolean) => ({ generatedAt: 1, enabled, claude: { proxied: false, accounts: [], combined: null, routing: { cacheTtlMs: 1, fiveHourFloor: 10, weeklyFloor: 10, fiveHourComfort: 50, scoreTie: 0, coldMoveRatio: 1 }, nextNewWork: null }, openai: { proxied: false, accounts: [] } });
  test("watch on open, unwatch on close/background, re-watch on foreground and reconnect", async () => {
    const { app, daemon, bridge } = await ready();
    daemon.on("accounts", (cmd, d) => { if ((cmd as { watch?: boolean }).watch) d.reply(cmd, { type: "accounts", snapshot: snap(true) } as Event); });
    app.openConversation("c1");
    app.ops.accounts.show("c1", () => {});
    await until(() => !!app.ops.accounts.snapshot.value);
    const watches = () => daemon.received.filter((c) => c.type === "accounts").map((c) => (c as { watch?: boolean }).watch);
    expect(daemon.received.find((c) => c.type === "accounts")).toMatchObject({ watch: true, convId: "c1" });
    bridge.emit({ type: "app.state", state: "background" });
    await until(() => watches().at(-1) === false);
    bridge.emit({ type: "app.state", state: "active" });
    await until(() => watches().at(-1) === true);
    // Pushes without reqId refresh the open screen.
    daemon.push({ type: "accounts", snapshot: { ...snap(true), generatedAt: 99 } } as Event);
    await until(() => app.ops.accounts.snapshot.value?.generatedAt === 99);
    bridge.dropSSH();
    await tick(20);
    bridge.setSSH({ state: "connected", error: undefined });
    await until(() => watches().length >= 4 && watches().at(-1) === true, 3000);
    app.ops.accounts.hide();
    await until(() => watches().at(-1) === false);
  });

  for (const state of ["closed", "background", "open", "inactive"] as const) {
    test(`reconnecting with Accounts ${state} leaves only the visible watch`, async () => {
      const { app, daemon, bridge } = await ready();
      const watched = () => daemon.received.filter(c => c.type === "accounts" && c.watch);
      daemon.on("accounts", (cmd, d) => {
        if (cmd.type === "accounts" && cmd.watch) d.reply(cmd, { type: "accounts", snapshot: snap(true) } as Event);
      });
      if (state === "inactive") {
        app.ops.accounts.show("c1", () => {});
        await until(() => !!app.ops.accounts.snapshot.peek());
        bridge.emit({ type: "app.state", state: "inactive" });
      }
      bridge.dropSSH();
      await until(() => app.client.status.peek() === "offline");
      const before = watched().length;
      if (state !== "inactive") app.ops.accounts.show("c1", () => {});
      if (state === "closed") app.ops.accounts.hide();
      if (state === "background") bridge.emit({ type: "app.state", state: "background" });
      bridge.setSSH({ state: "connected" });
      await until(() => app.client.status.peek() === "ready");
      if (state === "inactive") bridge.emit({ type: "app.state", state: "active" });
      await Promise.resolve();
      await app.client.probe();
      expect(watched().length - before).toBe(state === "open" || state === "inactive" ? 1 : 0);
    });
  }

  test("a single-account answer closes the screen with the hint", async () => {
    const { app, daemon } = await ready();
    daemon.on("accounts", (cmd, d) => d.reply(cmd, { type: "accounts", snapshot: snap(false) } as Event));
    let hint = "";
    app.ops.accounts.show(null, (h) => { hint = h; });
    await until(() => !!hint);
    expect(hint).toContain("needs more than one account");
    expect(app.ops.accounts.open.value).toBe(false);
  });
});

describe("BTW (PAR-305/306)", () => {
  test("ask, guard while answering, follow-up, close; restored from conversation_loaded", async () => {
    const { app, daemon } = await ready();
    daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("c1", { btw: { sessionId: "old", query: "q0", provider: "anthropic", model: "m", startedAt: 1, endedAt: 2, phase: "complete", text: "a0", status: "Complete" } })));
    app.openConversation("c1");
    await until(() => app.ops.btw.peek("c1")?.sessionId === "old");
    expect(app.ops.btw.ask("c1", "next?")).toBeNull();
    const fu = daemon.received.find((c) => c.type === "btw_followup") as unknown as { sessionId: string; turnId: string; query: string } | undefined;
    await until(() => daemon.received.some((c) => c.type === "btw_followup"));
    expect(daemon.received.find((c) => c.type === "btw_followup")).toMatchObject({ sessionId: "old", query: "next?" });
    void fu;
    expect(app.ops.btw.ask("c1", "again")).toBe("Wait for the current /btw answer before asking a follow-up.");
    expect(app.ops.btw.close("c1")).toBe(true);
    await until(() => daemon.received.some((c) => c.type === "btw_close"));
    expect(app.ops.btw.peek("c1")).toBeNull();
  });

  test("unconfirmed starts are re-sent after a reconnect until settled", async () => {
    const { app, daemon, bridge } = await ready();
    app.openConversation("c1");
    expect(app.ops.btw.ask("c1", "why?")).toBeNull();
    await until(() => daemon.received.filter((c) => c.type === "btw_query").length === 1);
    const q = daemon.received.find((c) => c.type === "btw_query") as { sessionId: string };
    bridge.dropSSH();
    await tick(20);
    bridge.setSSH({ state: "connected", error: undefined });
    await until(() => daemon.received.filter((c) => c.type === "btw_query").length === 2, 3000);
    daemon.push({ type: "btw_mutation_settled", convId: "c1", sessionId: q.sessionId, mutation: "start" } as Event);
    daemon.push({ type: "btw_started", sessionId: q.sessionId, convId: "c1", query: "why?", provider: "anthropic", model: "m", startedAt: 1 } as Event);
    daemon.push({ type: "btw_text_chunk", convId: "c1", sessionId: q.sessionId, text: "because" } as Event);
    await until(() => app.ops.btw.peek("c1")?.turns[0]?.text === "because");
    expect(app.ops.btw.replay.size).toBe(0);
  });
});

describe("goals, Chrono, tasks, system prompt", () => {
  test("set_goal / chrono / list_tasks / stop_task / get_system_prompt round trips", async () => {
    const { app, daemon } = await ready();
    daemon.on("set_goal", (cmd, d) => d.reply(cmd, { type: "goal_updated", convId: "c1", goal: { objective: "ship", status: "active", createdAt: 1, updatedAt: 1, turns: 0 }, message: "Goal set." } as Event));
    const g = await app.ops.setGoal("c1", "set", "ship", 3_600_000);
    expect(g?.message).toBe("Goal set.");
    expect(daemon.received.find((c) => c.type === "set_goal")).toMatchObject({ convId: "c1", action: "set", objective: "ship", maxTimeMs: 3_600_000 });
    expect(app.ops.goalMessage.value?.text).toBe("Goal set.");

    const s = { id: "chrono:abc", title: "t", nextAt: Date.now() + 60_000, kind: "message", payload: "hi", status: "scheduled" };
    daemon.on("chrono", (cmd, d) => d.reply(cmd, { type: "chrono_result", convId: "c1", action: (cmd as { action: string }).action, schedules: [s], ...((cmd as { action: string }).action === "create" ? { created: s } : {}) } as Event));
    const r = await app.ops.chronoRequest("c1", { action: "create", at: Date.now() + 60_000, message: "hi" });
    expect(r.created?.id).toBe("chrono:abc");
    expect(app.ops.chronoState("c1").value.schedules.length).toBe(1);
    expect(daemon.received.find((c) => c.type === "chrono")).toMatchObject({ action: "create", message: "hi" });

    daemon.on("list_tasks", (cmd, d) => d.reply(cmd, { type: "tasks_list", tasks: [{ id: "t1", kind: "background", title: "sleep 100", startedAt: 1, ownerConversationId: "c1", status: "running", pid: 42 }, { id: "t2", kind: "background", title: "x", startedAt: 1, ownerConversationId: "c2", status: "running" }] } as Event));
    await app.ops.listTasks("c1");
    expect(app.ops.tasksState("c1").value.tasks.map((t) => t.id)).toEqual(["t1"]);
    daemon.on("stop_task", (cmd, d) => d.reply(cmd, { type: "task_stopped", convId: "c1", taskId: "t1", status: "stopping" } as Event));
    await app.ops.stopTask("c1", "t1");
    expect(daemon.received.find((c) => c.type === "stop_task")).toMatchObject({ convId: "c1", taskId: "t1" });
    expect(app.ops.stopping.value.has("t1")).toBe(true);

    daemon.on("get_system_prompt", (cmd, d) => d.reply(cmd, { type: "system_prompt", systemPrompt: "You are…" } as Event));
    expect(await app.ops.loadSystemPrompt("c1")).toBe("You are…");
    expect(daemon.received.find((c) => c.type === "get_system_prompt")).toMatchObject({ convId: "c1" });
  });

  test("/goal without a conversation creates one carrying the goal", async () => {
    const { app, daemon } = await ready();
    daemon.on("new_conversation", (cmd, d) => d.reply(cmd, { type: "conversation_created", convId: (cmd as { convId: string }).convId, provider: "anthropic", model: "m", effort: "low", fastMode: false } as Event));
    app.openConversation(null);
    await app.submit("/goal max-time 2h ship the release");
    const nc = daemon.received.find((c) => c.type === "new_conversation") as unknown as Record<string, unknown>;
    expect(nc).toMatchObject({ goalObjective: "ship the release", goalMaxTimeMs: 7_200_000 });
    expect(app.ui.openConvId.value).toBe(nc.convId as string);
  });
});

describe("usage + diagnostics", () => {
  test("usage_update is timestamped, cached and survives a cold start", async () => {
    const { app: a1, daemon, bridge } = await ready();
    daemon.push({ type: "usage_update", provider: "anthropic", usage: { fiveHour: { utilization: 40, resetsAt: null }, sevenDay: null } } as Event);
    await until(() => !!a1.ops.usage.get("anthropic"));
    expect(a1.ops.usage.get("anthropic")?.fiveHour?.utilization).toBe(40);
    await a1.persist.flush();
    const cached = bridge.storage.get("cache/usage")!;
    a1.dispose();
    app = null;
    const b2 = new FakeBridge();
    b2.storage.set("cache/usage", cached);
    await b2.start();
    const a2 = new App(b2);
    app = a2;
    await a2.hydrate();
    a2.start();
    await until(() => a2.ops.usage.get("anthropic")?.fiveHour?.utilization === 40);
  });

  test("shell.log warnings/errors are recorded, persisted, and boots are logged", async () => {
    const { app, bridge } = await ready();
    bridge.send("shell.log", { level: "error", message: "js error: boom", data: { line: 3 } });
    bridge.send("shell.log", { level: "info", message: "ignored" });
    expect(app.ops.diagnostics.log.value.map((l) => l.message)).toEqual(["js error: boom"]);
    expect(calls(bridge, "shell.log").length).toBe(2);
    await until(() => app.ops.diagnostics.boots.value.length === 1);
    await app.persist.flush();
    expect(JSON.parse(bridge.storage.get("diag/log")!)[0]).toMatchObject({ level: "error", message: "js error: boom", data: "{\"line\":3}" });
    expect(JSON.parse(bridge.storage.get("diag/boots")!)[0]).toMatchObject({ version: "fake", boots: 1 });
  });
});

describe("notification previews across reconnects", () => {
  const failed = {
    type: "conversation_updated", summary: summary("c2", { ownerChat: true }),
    ownerTurnFinished: true, ownerTurnFailed: true,
  } as const;

  test("a turn failure delivered with the reconnect pong still gets its error banner", async () => {
    const { app, daemon, bridge } = await ready();
    app.settings.update({ notifyOnComplete: true });
    await app.client.probe();
    bridge.dropSSH();
    await until(() => app.client.status.peek() === "offline");
    daemon.on("ping", (cmd, d) => {
      if (cmd.type === "ping" && cmd.updateStatusOnly) return d.reply(cmd, { type: "pong" });
      d.push({ type: "pong", reqId: cmd.reqId }, failed);
    });
    daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("c2", {
      entries: [{ type: "system", text: "✗ Connection failed" }],
    })));
    bridge.setSSH({ state: "connected" });
    await until(() => app.client.connections.peek() === 2);
    await app.client.probe();
    await app.client.probe();
    expect(calls(bridge, "notifications.post")).toMatchObject([{ threadId: "c2", body: "✗ Connection failed" }]);
    expect(daemon.types().filter(t => t === "get_history_revisions")).toHaveLength(2);
    expect(daemon.received.find(c => c.type === "load_conversation")).toMatchObject({ peek: true });
  });

  test("an expired preview capability check can recover on the same connection", async () => {
    const { app, daemon, bridge } = await ready();
    let release!: () => void;
    const upload = new Promise<void>(resolve => { release = resolve; });
    bridge.handlers["channel.write"] = ({ data }) => {
      if (JSON.parse(data).type === "list_tasks") return upload;
    };
    app.client.send({ type: "list_tasks" });
    app.settings.update({ notifyOnComplete: true });
    // Simulate foreground after suspension with the probe still in the write queue.
    const now = Date.now;
    try {
      Date.now = () => now() + 10_000;
      release();
      expect(await app.client.probe()).toBe(true);
    } finally { Date.now = now; }
    expect(daemon.types()).not.toContain("get_history_revisions");
    daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("c2", {
      entries: [{ type: "system", text: "New message text", metadata: { kind: "sent_message" } }],
    })));
    daemon.push({ type: "conversation_updated", summary: summary("c2"), ownerMessage: true });
    await until(() => calls(bridge, "notifications.post").length === 1);
    expect(calls(bridge, "notifications.post")[0]?.body).toBe("New message text");
    expect(daemon.types().filter(t => t === "get_history_revisions")).toHaveLength(1);
    expect(daemon.opens).toBe(1);
  });

  test("an old daemon never receives a peek that would mark the chat read", async () => {
    const { app, daemon, bridge } = await ready();
    daemon.on("get_history_revisions", (cmd, d) => d.reply(cmd, { type: "error", message: "Unknown command" }));
    app.settings.update({ notifyOnComplete: true });
    await app.client.probe();
    for (const id of ["c1", "c2"]) daemon.push({ type: "conversation_updated", summary: summary(id), ownerMessage: true });
    await until(() => calls(bridge, "notifications.post").length === 2);
    expect(daemon.types().filter(t => t === "get_history_revisions")).toHaveLength(1);
    expect(daemon.types()).not.toContain("load_conversation");
  });
});
