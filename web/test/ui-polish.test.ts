/** App-wide wording: relative time, connection status, the picker header. */
import { describe, expect, test } from "bun:test";
import "../src/commands/builtin";
import { macroCatalog } from "../src/commands/macros";
import { argumentName, getCommand } from "../src/commands/registry";
import { completionContext, completionHeading, type SlashEnv } from "../src/commands/syntax";
import type { SSHState } from "../src/bridge/types";
import { connectionView } from "../src/state/connection";
import { formatAgo } from "../src/ui/time";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("relative time (the old app's sidebar style)", () => {
  test("RelativeDateTimeFormatter .abbreviated .numeric, 'now' under a minute", () => {
    const now = 1_800_000_000_000;
    expect(formatAgo(now - 30_000, now)).toBe("now");
    expect(formatAgo(now + 30_000, now)).toBe("now");
    expect(formatAgo(now - 5 * MIN, now)).toBe("5 min. ago");
    expect(formatAgo(now - 2 * HOUR - 10 * MIN, now)).toBe("2 hr. ago");
    expect(formatAgo(now - 3 * DAY, now)).toBe("3 days ago");
    expect(formatAgo(now - DAY, now)).toBe("1 day ago");
    expect(formatAgo(now - 8 * DAY, now)).toBe("1 wk. ago");
    expect(formatAgo(now - 65 * DAY, now)).toBe("2 mo. ago");
    expect(formatAgo(now - 400 * DAY, now)).toBe("1 yr. ago");
    expect(formatAgo(now + 5 * MIN, now)).toBe("in 5 min.");
  });
});

describe("connection status wording", () => {
  const ssh = (state: SSHState["state"], error?: string): SSHState => ({ state, attempt: 1, host: "whale", hostKeyFingerprint: "x", ...(error ? { error } : {}) });
  test("one label per phase, the error alongside", () => {
    expect(connectionView("ready", ssh("connected"), null)).toMatchObject({ phase: "connected", connected: true, label: "Connected" });
    expect(connectionView("handshaking", ssh("connected"), null)).toMatchObject({ label: "Syncing…", pending: true });
    expect(connectionView("connecting", ssh("connecting"), "old")).toMatchObject({ label: "Connecting…", error: null, pending: true });
    expect(connectionView("offline", ssh("waiting", "timed out"), null)).toMatchObject({ phase: "retrying", label: "Offline · retrying", error: "timed out" });
    expect(connectionView("offline", ssh("failed", "host key mismatch"), null)).toMatchObject({ phase: "failed", label: "Connection failed", error: "host key mismatch" });
    expect(connectionView("connecting", ssh("connected"), "channel closed")).toMatchObject({ phase: "reconnecting", label: "Reconnecting…", error: "channel closed", pending: false });
    expect(connectionView("connecting", null, null)).toMatchObject({ label: "Connecting…" });
    expect(connectionView("offline", null, "no bridge")).toMatchObject({ label: "Offline", error: "no bridge" });
  });
});

describe("picker header", () => {
  const env: SlashEnv = {
    commandRoots: [], macros: macroCatalog(null), commandArgs: () => ({}), inlineArgs: () => ({}),
    customModelProviders: new Set(), queueTargetEnd: () => null,
  };
  const heading = (text: string, counts = { commands: 3, macros: 0 }) => completionHeading(env, completionContext(text)!, counts);
  test("names Commands, Macros, Files or the argument being completed", () => {
    expect(heading("/")).toEqual({ title: "Commands", prefix: "" });
    expect(heading("/co", { commands: 0, macros: 2 })).toEqual({ title: "Macros", prefix: "" });
    expect(heading("/model ")).toEqual({ title: "Provider", prefix: "/model" });
    expect(heading("/model ant")).toEqual({ title: "Provider", prefix: "/model" });
    expect(heading("/model anthropic ")).toEqual({ title: "Model", prefix: "/model anthropic" });
    expect(heading("/effort ")).toEqual({ title: "Level", prefix: "/effort" });
    expect(heading("/fast ")).toEqual({ title: "Fast mode", prefix: "/fast" });
    expect(heading("/default-model openai gpt ")).toEqual({ title: "Effort", prefix: "/default-model openai gpt" });
    expect(heading("/tool ", { commands: 0, macros: 2 })).toEqual({ title: "Options", prefix: "/tool" });
    expect(heading("hello /model ")).toEqual({ title: "Provider", prefix: "/model" });
    expect(completionHeading(env, completionContext("see ~/Desk")!, { commands: 0, macros: 0 })).toEqual({ title: "Files", prefix: "" });
  });
  test("argument names come from argNames, else plain usage tokens", () => {
    expect(argumentName(getCommand("rename")!, [])).toBe("title");
    expect(argumentName(getCommand("trim")!, ["messages"])).toBe("count");
    expect(argumentName(getCommand("model")!, ["a", "b"])).toBeUndefined();
  });
});
