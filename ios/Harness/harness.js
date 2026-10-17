// Exocortex shell bridge harness: a permanent diagnostics page embedded when
// web/dist is absent. Exercises every bridge v1 method/event (docs/BRIDGE.md),
// runs a non-destructive self-test on boot, and logs results via shell.log
// (prefix "HARNESS") so they are visible in os_log / Console.app.
"use strict";

const V1_METHODS = [
  "shell.hello", "shell.ready", "shell.reload", "shell.log", "shell.openURL", "shell.setIdleTimerDisabled",
  "shell.setAppearance", "shell.setBackgroundWork", "shell.getState",
  "ssh.status", "ssh.connect", "ssh.disconnect", "channel.open", "channel.write", "channel.close", "identity.get",
  "storage.get", "storage.getMany", "storage.set", "storage.setMany", "storage.remove", "storage.list", "storage.removePrefix",
  "notifications.status", "notifications.request", "notifications.post", "notifications.remove", "notifications.setBadge",
  "push.register",
  "audio.permission", "audio.start", "audio.stop", "audio.cancel", "audio.list", "audio.read", "audio.delete",
  "audio.play", "audio.stopPlayback",
  "media.pickPhotos", "media.takePhoto", "media.pickDocuments", "media.clipboardImage", "media.save",
  "haptics.impact", "haptics.selection", "haptics.notification",
  "clipboard.writeText", "clipboard.readText", "share.present", "keyboard.dismiss",
  "updates.status", "updates.check", "updates.apply", "updates.rollback", "updates.list",
];

const $ = (id) => document.getElementById(id);
const exo = (method, params) => window.webkit.messageHandlers.exo.postMessage({ method, params });
const log = (level, message, data) => exo("shell.log", { level, message, data }).catch(() => {});
const listeners = new Set();
const eventLines = [];
let hello = null;

function short(value, n = 160) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return s && s.length > n ? s.slice(0, n) + "…" : s;
}

function record(e) {
  let text;
  if (e.type === "channel.lines") text = `${e.channelId} +${e.lines.length} ${short(e.lines[0], 120)}`;
  else if (e.type === "channel.data") text = `${e.channelId} ${e.base64.length} b64 chars`;
  else if (e.type === "audio.level") return; // too chatty for the log; shown in the summary
  else { const { type, ...rest } = e; text = short(rest, 240); }
  eventLines.push(`${new Date().toISOString().slice(11, 23)} ${e.type} ${text}`);
  if (eventLines.length > 150) eventLines.splice(0, eventLines.length - 150);
  $("events").textContent = eventLines.slice().reverse().join("\n");
}

window.__exoNative = {
  dispatch(events) {
    for (const e of events) {
      try { record(e); } catch (_) {}
      if (!["channel.lines", "channel.data", "audio.level"].includes(e.type)) log("info", "HARNESS event " + e.type, e);
      for (const l of listeners) { try { l(e); } catch (err) { console.error(err); } }
      if (e.type === "keyboard") onKeyboard(e);
      if (e.type === "url.open") onURL(e.url);
      if (e.type === "updates.staged" && e.applyImmediately) {
        log("info", "HARNESS applying immediately " + e.version);
        exo("updates.apply").catch((err) => log("warn", "HARNESS apply failed " + err));
      }
      if (e.type === "audio.level") levelEvents += 1;
    }
  },
};

function waitFor(predicate, timeoutMs, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { listeners.delete(fn); reject(new Error(`timeout waiting for ${what}`)); }, timeoutMs);
    const fn = (e) => { if (predicate(e)) { clearTimeout(timer); listeners.delete(fn); resolve(e); } };
    listeners.add(fn);
  });
}

// ---------------------------------------------------------------- keyboard

function onKeyboard(e) {
  const root = document.documentElement.style;
  root.setProperty("--kb", `${e.height}px`);
  root.setProperty("--kb-duration", `${e.duration}s`);
  root.setProperty("--kb-curve", e.curve);
  setTimeout(() => {
    const footer = $("composer").getBoundingClientRect();
    log("info", "HARNESS keyboard probe", {
      visible: e.visible, height: e.height, scrollY: window.scrollY,
      scrollTop: document.scrollingElement ? document.scrollingElement.scrollTop : null,
      viewportOffsetTop: window.visualViewport ? window.visualViewport.offsetTop : null,
      viewportHeight: window.visualViewport ? window.visualViewport.height : null,
      innerHeight: window.innerHeight, footerBottom: footer.bottom, footerTop: footer.top,
    });
  }, (e.duration || 0.25) * 1000 + 100);
}

// ---------------------------------------------------------------- self-test

const results = [];
function result(name, ok, detail) {
  results.push({ name, ok, detail });
  const div = document.createElement("div");
  div.className = `result ${ok === null ? "pending" : ok ? "ok" : "fail"}`;
  div.textContent = `${ok === null ? "INFO" : ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + short(detail, 200) : ""}`;
  $("results").appendChild(div);
  log(ok === false ? "warn" : "info", `HARNESS ${ok === null ? "INFO" : ok ? "PASS" : "FAIL"} ${name}`, detail === undefined ? undefined : { detail });
}

async function check(name, fn) {
  try {
    const detail = await fn();
    result(name, true, detail);
  } catch (err) {
    result(name, false, String(err && err.message ? err.message : err));
  }
}

function assert(cond, message) { if (!cond) throw new Error(message); }

async function expectReject(promise, code) {
  try { await promise; } catch (err) {
    const text = String(err && err.message ? err.message : err);
    assert(text.startsWith(code + ":"), `expected ${code}, got ${text}`);
    return text;
  }
  throw new Error(`expected rejection ${code}`);
}

async function selfTest() {
  $("results").textContent = "";
  results.length = 0;
  const started = Date.now();

  await check("hello", async () => {
    assert(hello.bridgeVersion === 1, "bridgeVersion");
    const missing = V1_METHODS.filter((m) => !hello.methods.includes(m));
    assert(missing.length === 0, "missing methods: " + missing.join(", "));
    return `${hello.methods.length} methods, bundle ${hello.bundle.version} (${hello.bundle.source})`;
  });

  await check("errors", async () => {
    await expectReject(exo("nope.method", {}), "unknown_method");
    await expectReject(exo("storage.get", { key: "../escape" }), "bad_params");
    await expectReject(exo("storage.set", { key: "a" }), "bad_params");
    return "unknown_method + bad_params";
  });

  await check("storage", async () => {
    await exo("storage.removePrefix", { prefix: "harness/test/" });
    await exo("storage.set", { key: "harness/test/a", value: "1" });
    await exo("storage.setMany", { entries: { "harness/test/b": "two", "harness/test/c/d": "{\"x\":3}" } });
    assert((await exo("storage.get", { key: "harness/test/a" })) === "1", "get a");
    const many = await exo("storage.getMany", { keys: ["harness/test/b", "harness/test/missing"] });
    assert(many["harness/test/b"] === "two" && many["harness/test/missing"] === null, "getMany " + JSON.stringify(many));
    const listed = await exo("storage.list", { prefix: "harness/test/" });
    assert(JSON.stringify(listed.keys) === JSON.stringify(["harness/test/a", "harness/test/b", "harness/test/c/d"]), "list " + JSON.stringify(listed));
    await exo("storage.remove", { key: "harness/test/a" });
    assert((await exo("storage.get", { key: "harness/test/a" })) === null, "removed");
    await exo("storage.removePrefix", { prefix: "harness/test/" });
    assert((await exo("storage.list", { prefix: "harness/test/" })).keys.length === 0, "removePrefix");
    const boots = Number((await exo("storage.get", { key: "harness/boots" })) || "0") + 1;
    await exo("storage.set", { key: "harness/boots", value: String(boots) });
    return `ok (boot #${boots} of this install)`;
  });

  await check("shell.getState", async () => {
    const s = await exo("shell.getState");
    assert(typeof s.appState === "string" && s.network && s.keyboard, JSON.stringify(s));
    return s;
  });

  await check("identity.get", async () => {
    const id = await exo("identity.get");
    assert(id.publicKey.startsWith("ssh-ed25519 ") && id.fingerprint.startsWith("SHA256:"), JSON.stringify(id));
    return `${id.fingerprint} ${id.publicKey.slice(-20)}`;
  });

  await check("updates.status/list", async () => {
    const s = await exo("updates.status");
    assert(s.shellBuild === hello.shell.build && s.current.version === hello.bundle.version, JSON.stringify(s));
    const l = await exo("updates.list");
    assert(Array.isArray(l.bundles) && l.bundles.some((b) => b.active), JSON.stringify(l));
    return { state: s.state, staged: s.staged ? s.staged.version : null, bundles: l.bundles.length, lastError: s.lastError };
  });

  await check("notifications.status", async () => (await exo("notifications.status")).authorization);
  await check("audio.permission", async () => (await exo("audio.permission", {})).status);
  await check("audio.list", async () => `${(await exo("audio.list")).recordings.length} recordings`);
  await check("haptics", async () => {
    await exo("haptics.selection");
    await exo("haptics.impact", { style: "light" });
    await expectReject(exo("haptics.impact", { style: "bogus" }), "bad_params");
    return "ok";
  });
  await check("clipboard", async () => {
    const text = `harness ${Date.now()}`;
    await exo("clipboard.writeText", { text });
    const read = await exo("clipboard.readText");
    assert(read === text, `read back ${read}`);
    return "round-trip";
  });

  await check("ssh connected", async () => {
    let s = await exo("ssh.connect");
    if (s.state !== "connected") s = await waitFor((e) => e.type === "ssh.state" && e.state === "connected", 30000, "ssh connected");
    return `${s.host} ${s.hostKeyFingerprint}`;
  });

  await check("daemon ping/pong over channel 46281", async () => {
    const { channelId } = await exo("channel.open", { port: 46281, framing: "lines" });
    const reqId = `harness-${Date.now()}`;
    const pong = waitFor((e) => e.type === "channel.lines" && e.channelId === channelId &&
      e.lines.some((l) => l.includes('"pong"') && l.includes(reqId)), 15000, "pong");
    await exo("channel.write", { channelId, data: JSON.stringify({ type: "ping", reqId }) + "\n" });
    const e = await pong;
    const line = e.lines.find((l) => l.includes(reqId));
    // On a slow link the CLOSE can queue behind the daemon's post-ping burst.
    const closed = waitFor((ev) => ev.type === "channel.closed" && ev.channelId === channelId, 20000, "channel.closed");
    await exo("channel.close", { channelId });
    await closed;
    return `${channelId}: ${line.length} byte pong`;
  });

  await check("raw channel 46283 GET /v1/health", async () => {
    let channelId;
    try {
      ({ channelId } = await exo("channel.open", { port: 46283, framing: "raw" }));
    } catch (err) {
      return `update server unreachable: ${err.message || err}`;
    }
    const chunks = [];
    const closed = new Promise((resolve) => {
      const fn = (e) => {
        if (e.channelId !== channelId) return;
        if (e.type === "channel.data") chunks.push(atob(e.base64));
        if (e.type === "channel.closed") { listeners.delete(fn); resolve(); }
      };
      listeners.add(fn);
    });
    await exo("channel.write", { channelId, encoding: "base64",
      data: btoa("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n") });
    await Promise.race([closed, new Promise((r) => setTimeout(r, 10000))]);
    const text = chunks.join("");
    return text ? short(text.replace(/\r\n/g, " | "), 160) : "channel closed without a response (server not running?)";
  });

  const pass = results.filter((r) => r.ok === true).length;
  const fail = results.filter((r) => r.ok === false).length;
  log(fail ? "warn" : "info", `HARNESS SELFTEST DONE pass=${pass} fail=${fail} in ${Date.now() - started}ms`);
}

// ---------------------------------------------------------------- controls

let lastRecording = null;
let levelEvents = 0;
const CONTROLS = {
  "shell": {
    "reload": () => exo("shell.reload", { applyStaged: false }),
    "openURL": () => exo("shell.openURL", { url: "https://example.com" }),
    "idle off": () => exo("shell.setIdleTimerDisabled", { disabled: true }),
    "idle on": () => exo("shell.setIdleTimerDisabled", { disabled: false }),
    "dark bg": () => exo("shell.setAppearance", { backgroundColor: "#000000", statusBarStyle: "light" }),
    "blue bg": () => exo("shell.setAppearance", { backgroundColor: "#10233a", statusBarStyle: "light" }),
    "bg work on": () => exo("shell.setBackgroundWork", { active: true, reason: "harness" }),
    "bg work off": () => exo("shell.setBackgroundWork", { active: false }),
    "state": () => exo("shell.getState"),
    "self-test": () => selfTest(),
    // Escape-hatch test: the next 2 boots never call shell.ready.
    "skip ready x2": () => exo("storage.set", { key: "harness/skipReady", value: "2" }),
    "throw": () => { setTimeout(() => { throw new Error("harness test error"); }, 0); return "thrown"; },
  },
  "ssh": {
    "status": () => exo("ssh.status"),
    "connect": () => exo("ssh.connect"),
    "disconnect": () => exo("ssh.disconnect"),
    "identity": () => exo("identity.get"),
    // Write ordering + line coalescing under load. The daemon answers an
    // unknown command with one error per reqId and does nothing else (it
    // collapses bursts of pings, so those cannot be counted).
    "echo x300": async () => {
      const { channelId } = await exo("channel.open", { port: 46281 });
      const ids = Array.from({ length: 300 }, (_, i) => `stress-${i}`);
      const seen = [];
      let events = 0;
      const done = new Promise((resolve) => {
        const fn = (e) => {
          if (e.type !== "channel.lines" || e.channelId !== channelId) return;
          events += 1;
          for (const l of e.lines) { const m = /"reqId":"(stress-\d+)"/.exec(l); if (m) seen.push(m[1]); }
          if (seen.length >= ids.length) { listeners.delete(fn); resolve(); }
        };
        listeners.add(fn);
      });
      const started = performance.now();
      await Promise.all(ids.map((reqId) => exo("channel.write", { channelId, data: JSON.stringify({ type: "harness_echo_probe", reqId, pad: "x".repeat(2000) }) + "\n" })));
      await Promise.race([done, new Promise((r) => setTimeout(r, 20000))]);
      await exo("channel.close", { channelId });
      const inOrder = seen.every((id, i) => id === ids[i]);
      return { replies: seen.length, inOrder, linesEvents: events, ms: Math.round(performance.now() - started) };
    },
    // Large lines through flow control: list_conversations is read-only and
    // returns one >1 MiB line (above the shell's 1 MiB inbound watermark).
    "list x3": async () => {
      const { channelId } = await exo("channel.open", { port: 46281 });
      const sizes = [];
      const done = new Promise((resolve) => {
        const fn = (e) => {
          if (e.type !== "channel.lines" || e.channelId !== channelId) return;
          for (const l of e.lines) if (l.includes('"reqId":"big-')) sizes.push(l.length);
          if (sizes.length >= 3) { listeners.delete(fn); resolve(); }
        };
        listeners.add(fn);
      });
      const started = performance.now();
      for (let i = 0; i < 3; i++) await exo("channel.write", { channelId, data: JSON.stringify({ type: "list_conversations", reqId: `big-${i}` }) + "\n" });
      await Promise.race([done, new Promise((r) => setTimeout(r, 30000))]);
      await exo("channel.close", { channelId });
      return { sizes, ms: Math.round(performance.now() - started) };
    },
    "hold 46281": async () => (await exo("channel.open", { port: 46281 })).channelId,
  },
  "notifications": {
    "status": () => exo("notifications.status"),
    "request": () => exo("notifications.request"),
    "post in 3s": () => new Promise((r) => setTimeout(r, 3000)).then(() =>
      exo("notifications.post", { id: `h-${Date.now()}`, title: "Harness", body: "Tap me", threadId: "harness", data: { from: "harness" } })),
    "remove thread": () => exo("notifications.remove", { threadId: "harness" }),
    "badge 3": () => exo("notifications.setBadge", { count: 3 }),
    "badge 0": () => exo("notifications.setBadge", { count: 0 }),
    "push.register": () => exo("push.register"),
  },
  "audio": {
    "permission?": () => exo("audio.permission", { request: true }),
    "start": async () => { levelEvents = 0; return (lastRecording = (await exo("audio.start")).recordingId); },
    "stop": async () => ({ ...(await exo("audio.stop")), levelEvents }),
    "cancel": () => exo("audio.cancel"),
    "list": () => exo("audio.list"),
    "play last": () => exo("audio.play", { recordingId: lastRecording }),
    "stop play": () => exo("audio.stopPlayback"),
    "read last": async () => short(await exo("audio.read", { recordingId: lastRecording }), 80),
    "delete last": () => exo("audio.delete", { recordingId: lastRecording }),
  },
  "media": {
    "photos": async () => summarizeFiles(await exo("media.pickPhotos", { limit: 3 })),
    "camera": async () => summarizeFiles(await exo("media.takePhoto")),
    "documents": async () => summarizeFiles(await exo("media.pickDocuments", { maxTextChars: 2000 })),
    "clipboard img": async () => summarizeFiles(await exo("media.clipboardImage")),
    "save text file": () => exo("media.save", { base64: btoa("hello from harness\n"), mimeType: "text/plain", name: "harness.txt" }),
    "share": () => exo("share.present", { text: "From the Exocortex harness", url: "https://yeyito.dev" }),
  },
  "haptics/keyboard": {
    "impact": () => exo("haptics.impact", { style: "medium" }),
    "selection": () => exo("haptics.selection"),
    "success": () => exo("haptics.notification", { kind: "success" }),
    "dismiss kb": () => exo("keyboard.dismiss"),
    "read clip": () => exo("clipboard.readText"),
  },
  "updates": {
    "status": () => exo("updates.status"),
    "check": () => exo("updates.check"),
    "apply": () => exo("updates.apply"),
    "rollback": () => exo("updates.rollback"),
    "list": () => exo("updates.list"),
  },
};

function summarizeFiles(r) {
  return r.files.map((f) => ({ name: f.name, mimeType: f.mimeType, sizeBytes: f.sizeBytes, width: f.width, height: f.height,
    text: f.text ? short(f.text, 60) : undefined, pageCount: f.pageCount }));
}

function renderControls() {
  const root = $("controls");
  for (const [group, actions] of Object.entries(CONTROLS)) {
    const div = document.createElement("div");
    div.className = "group";
    div.innerHTML = `<b>${group}</b>`;
    for (const [label, fn] of Object.entries(actions)) {
      const b = document.createElement("button");
      b.textContent = label;
      b.onclick = async () => {
        try { record({ type: "result", label, value: await fn() }); }
        catch (err) { record({ type: "error", label, error: String(err && err.message ? err.message : err) }); }
      };
      div.appendChild(b);
    }
    root.appendChild(div);
  }
  $("send").onclick = () => { record({ type: "echo", text: $("input").value }); $("input").value = ""; };
}

// Drive any control from outside, e.g.
//   xcrun simctl openurl booted 'exocortex://harness/run?g=updates&a=rollback'
async function onURL(url) {
  const u = new URL(url);
  if (u.host !== "harness") return;
  const group = u.searchParams.get("g"), action = u.searchParams.get("a");
  const fn = CONTROLS[group] && CONTROLS[group][action];
  if (!fn) return log("warn", `HARNESS URL unknown control ${group}/${action}`);
  try { log("info", `HARNESS URL ${group}/${action} ok`, { value: await fn() }); }
  catch (err) { log("warn", `HARNESS URL ${group}/${action} failed`, { error: String(err && err.message ? err.message : err) }); }
}

// ---------------------------------------------------------------- boot

(async () => {
  renderControls();
  try {
    hello = await exo("shell.hello");
  } catch (err) {
    $("summary").textContent = "shell.hello failed: " + err;
    return;
  }
  const bundle = await fetch("bundle.json").then((r) => r.json()).catch(() => ({ version: "?" }));
  const skip = Number((await exo("storage.get", { key: "harness/skipReady" })) || "0");
  if (skip > 0) {
    await exo("storage.set", { key: "harness/skipReady", value: String(skip - 1) });
    log("warn", `HARNESS skipping shell.ready (${skip - 1} more)`);
    return;
  }
  await exo("shell.ready", { version: hello.bundle.version });
  $("summary").textContent =
    `shell ${hello.shell.version} (${hello.shell.build}) · bridge v${hello.bridgeVersion}\n` +
    `bundle ${hello.bundle.version} [${hello.bundle.source}${hello.bundle.firstBoot ? ", first boot" : ""}] (bundle.json ${bundle.version})\n` +
    `${hello.device.model} iOS ${hello.device.systemVersion} · ${hello.appState}\n` +
    `launch ${JSON.stringify(hello.launch)}`;
  $("methods").textContent = hello.methods.join("  ");
  log("info", "HARNESS hello", { bundle: hello.bundle, launch: hello.launch, methods: hello.methods.length });
  if (hello.launch.url) onURL(hello.launch.url);
  selfTest();
})();
