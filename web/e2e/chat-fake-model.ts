/**
 * Scripted fake model for the chat-view e2e (e2e/owner-chat.ts --finish), from
 * the Exocortex Chat-view audit (research/owner-chat-20261209/audit/B). Audit B fake model: an OpenAI-compatible endpoint that follows a script
 * chosen by a tag in the newest user message (e.g. "[S-TWO]"). Each tool
 * result advances the script one step. Untagged prompts get a one-line answer.
 *
 *   bun fake-model.ts --port 18742 [--hold 3]
 */
const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1]! : fallback;
};
const port = Number(arg("--port", "18742"));
const holdMs = Number(arg("--hold", "3")) * 1000;
const IMG = process.env.FAKE_IMG ?? "/tmp/none.png";

type Step =
  | { tool: string; args: Record<string, unknown>; hold?: number; text?: string }
  /** Several tool calls in one round, run in order (a message he sends during the first waits for the round). */
  | { tools: { tool: string; args: Record<string, unknown> }[]; hold?: number }
  | { text: string; hold?: number; slow?: boolean }
  | { status: number; body?: string; times?: number }
  | { breakAfter: string };

const LONG = [
  "Here is the full plan for the week, in detail.",
  "",
  "## Monday",
  "",
  "1. **MAT137** problem set 9 — due 11:59pm on Quercus",
  "2. CSC110 lab 10, room BA3175",
  "   - bring the HDMI cable",
  "   - laptop charged",
  "3. Gym at 6pm",
  "",
  "## Costs so far",
  "",
  "| Item | Amount | Paid |",
  "|---|---:|:---:|",
  "| Copa flight PTY | $812.40 | yes |",
  "| Textbook (Spivak) | $96.00 | no |",
  "| TTC monthly | $156.00 | yes |",
  "",
  "The integral from the problem set: $\\int_0^1 x^2\\,dx = \\frac{1}{3}$, and the series",
  "",
  "$$\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}$$",
  "",
  "A script to check the budget:",
  "",
  "```python",
  "import json",
  "budget = json.load(open('budget.json'))",
  "for item in budget['items']:",
  "    print(f\"{item['name']:<20} {item['amount']:>8.2f}\")",
  "```",
  "",
  "Links: [Quercus](https://q.utoronto.ca) and https://www.copaair.com/en/web/ca for the booking.",
  "",
  ...Array.from({ length: 40 }, (_, i) => `- Line ${i + 1} of the long reply: keep scrolling, more detail about item ${i + 1} follows here.`),
  "",
  "That's everything. **End of the long reply.**",
].join("\n");

const SCRIPTS: Record<string, Step[]> = {
  // His burst to a busy agent (Exocortex f4f3d018): he sends during the sleep; the send is stored before his message is taken.
  "S-BURST": [
    { tools: [{ tool: "bash", args: { command: "sleep 4; echo checked" } }, { tool: "send_user_message", args: { message: "On it: the build broke." } }], hold: 1 },
    { text: "Work log: told him.", hold: 1 },
  ],
  "S-TWO": [
    { tool: "send_user_message", args: { message: "First update: Copa has seats on the 19th." }, hold: 3 },
    { tool: "send_user_message", args: { message: "Second update: holding seat 14A for 20 min." }, hold: 3 },
    { text: "Done: booked Copa CM 451 on Dec 19, seat 14A. Confirmation 7XK2QP.", hold: 3 },
  ],
  "S-DUP": [
    { tool: "send_user_message", args: { message: "The tutorial is at 10am in BA1180." } },
    { text: "The tutorial is at 10am in BA1180." },
  ],
  "S-QSEND": [
    { tool: "send_user_message", args: { message: "Heads up: your OSAP payment posted ($2,140). Nothing to do." } },
    { text: "Logged the OSAP deposit; told him." },
  ],
  "S-QSILENT": [
    { tool: "bash", args: { command: "sleep 4; echo archived 2" } },
    { text: "Mail sweep: two newsletters archived, nothing for him." },
  ],
  "S-LONG": [{ text: LONG }],
  "S-LONGSEND": [
    { tool: "send_user_message", args: { message: LONG } },
    { text: "Sent the plan above." },
  ],
  "S-ATTACH": [
    { tool: "attach", args: { paths: [IMG] } },
    { tool: "send_user_message", args: { message: "Here's the seat map.", attachments: [IMG] } },
    { text: "Attached the seat map above too." },
  ],
  "S-ERR500": [{ status: 500, body: '{"error":{"message":"Internal server error (fake)"}}', times: 99 }],
  "S-ERR400": [{ status: 400, body: '{"error":{"message":"Invalid request: fake bad request"}}', times: 99 }],
  "S-ERRONCE": [{ status: 503, body: '{"error":{"message":"Service unavailable (fake)"}}', times: 1 }, { text: "Recovered after one retry: the answer is 42." }],
  "S-BREAK": [{ breakAfter: "Partial answer that will be cut off mid" }],
  "S-SLOWBASH": [
    { tool: "bash", args: { command: "sleep 25; echo done" } },
    { text: "Ran the slow job; it finished fine." },
  ],
  "S-CHRONO": [
    { tool: "chrono", args: { action: "sleep", duration: "40s", what: "waiting for the build" } },
    { text: "Slept 40s; the build is done." },
  ],
  "S-CHRONOLONG": [
    { tool: "chrono", args: { action: "sleep", duration: "6m", what: "waiting for the TA's reply" } },
    { text: "The TA replied: the midterm is in EX100." },
  ],
  "S-SUBMSG": [
    { tool: "exo", args: { message: { conversation: "1789038000000-pmount", text: "[S-QSEND] Flight subagent: Copa dropped to $612 for Dec 19." } } },
    { text: "Told the parent about the price drop." },
  ],
  "S-EXO": [
    { tool: "exo", args: { subagent: "[S-SUB] Check the TTC closure for this weekend. Working dir /tmp.", args: { model: "deepseek-v4-pro", title: "TTC check" } } },
    { text: "Started a subagent on the TTC check; I'll tell you what it finds." },
  ],
  "S-BG": [
    { tool: "bash", args: { command: "sleep 15; echo backup done", background: true } },
    { text: "Started the backup in the background." },
  ],
  "S-STREAM": [{ text: "Streaming a reply slowly, word by word, so the chat should hide it until it's done. ".repeat(4), slow: true }],
  "S-HOLD": [{ text: "Finally done after the long hold.", hold: 90 }],
  "S-THINKLONG": [{ text: "Answer after 20s.", hold: 20 }],
  // Talking through tools (Exocortex 6716fe81): $MSG is the [msg:ID] the daemon added to his message.
  "S-REACT": [{ tool: "react_to_message", args: { message_id: "$MSG", emoji: "👍" }, hold: 2 }, { text: "Work log: reacted.", hold: 1 }],
  "S-QUOTE": [{ tool: "send_user_message", args: { message: "Chapters 3 and 4, Friday at 10.", reply_to: "$MSG" }, hold: 2 }, { text: "Work log: answered.", hold: 1 }],
};

function messageText(message: any): string {
  return typeof message?.content === "string" ? message.content
    : Array.isArray(message?.content) ? message.content.map((part: any) => part?.text ?? "").join("\n") : "";
}

/** The script for this request and the step it is at (tool results since the tagged prompt). */
function plan(body: any): { name: string | null; step: number; lastUser: string } {
  const messages: any[] = body?.messages ?? [];
  let tagAt = -1; let name: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== "user") continue;
    const match = /\[(S-[A-Z0-9]+)\]/.exec(messageText(messages[i]));
    if (match && SCRIPTS[match[1]!]) { tagAt = i; name = match[1]!; break; }
    if (!name && tagAt < 0) { /* keep looking only through the newest user message */ break; }
  }
  const lastUser = messageText([...messages].reverse().find(m => m.role === "user"));
  if (!name) return { name: null, step: 0, lastUser };
  const step = messages.slice(tagAt + 1).filter(m => m.role === "tool").length;
  return { name, step, lastUser };
}

const errorCounts = new Map<string, number>();
const encoder = new TextEncoder();
const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
const USAGE = { usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 } };

Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: [{ id: "deepseek-v4-pro", object: "model" }, { id: "deepseek-v4-flash", object: "model" }] });
    }
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    const body = await req.json().catch(() => ({}));
    const { name, step, lastUser } = plan(body);
    const tools = (body?.tools ?? []).map((t: any) => t?.function?.name).join(",");
    console.log(new Date().toISOString(), "req", name ?? "-", "step", step, "tools", tools.slice(0, 300), "last:", lastUser.slice(0, 80).replace(/\n/g, " "));
    let current: Step = name ? (SCRIPTS[name]![step] ?? { text: "Script finished." }) : {
      text: /mail sweep|chrono|notification|delegation|subagent|finished|background|wake/i.test(lastUser)
        ? "Mail sweep: two newsletters archived, nothing for him."
        : /\[S-SUB\]/.test(lastUser) ? "TTC: Line 1 closed Sat-Sun between St George and Union; shuttle buses run."
        : "Nothing else today. PS8 is in; tomorrow is the 10am tutorial and the 6pm gym session.",
    };
    if ("status" in current) {
      const key = `${name}:${lastUser.length}:${body?.messages?.length}`;
      const n = errorCounts.get(key) ?? 0;
      if (n < (current.times ?? 1)) {
        errorCounts.set(key, n + 1);
        return new Response(current.body ?? "error", { status: current.status, headers: { "content-type": "application/json" } });
      }
      current = SCRIPTS[name!]![step + 1] ?? { text: "ok" };
    }
    // The newest user message's chat id (the daemon's hidden `[msg:ID]` line).
    const msgId = /\[msg:([a-z0-9]{5})\]\s*$/.exec(lastUser)?.[1] ?? "none0";
    if ("tool" in current) current = { ...current, args: JSON.parse(JSON.stringify(current.args).replaceAll("$MSG", msgId)) };
    const step2 = current;
    const stream = new ReadableStream({
      async start(controller) {
        const send = (text: string) => controller.enqueue(encoder.encode(text));
        const hold = ("hold" in step2 && step2.hold != null ? step2.hold * 1000 : holdMs);
        const end = Date.now() + hold;
        let n = 0;
        while (Date.now() < end) {
          send(chunk({ role: "assistant", reasoning_content: n === 0 ? "Checking the calendar and mail." : " …" }));
          n++;
          await Bun.sleep(1000);
        }
        if ("breakAfter" in step2) {
          send(chunk({ content: step2.breakAfter }));
          await Bun.sleep(500);
          controller.error(new Error("fake connection drop"));
          return;
        }
        if ("tools" in step2) {
          step2.tools.forEach((t, index) => send(chunk({ tool_calls: [{ index, id: `call_${Date.now()}_${index}`, type: "function", function: { name: t.tool, arguments: JSON.stringify(t.args) } }] })));
          send(`data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], ...USAGE })}\n\n`);
        } else if ("tool" in step2) {
          if (step2.text) send(chunk({ content: step2.text }));
          send(chunk({ tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: step2.tool, arguments: JSON.stringify(step2.args) } }] }));
          send(`data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], ...USAGE })}\n\n`);
        } else if ("text" in step2) {
          if (step2.slow) {
            for (const word of step2.text.split(/(?<= )/)) { send(chunk({ content: word })); await Bun.sleep(250); }
          } else {
            send(chunk({ content: step2.text }));
          }
          send(`data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...USAGE })}\n\n`);
        }
        send("data: [DONE]\n\n");
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  },
});
console.log(`audit fake model on 127.0.0.1:${port}, thinking ${holdMs / 1000}s per round`);
