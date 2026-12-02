// Plain-words terminal IO for the `seatlink` CLI. Everything the CLI prints goes through here, so
// tests can read it back and feed answers without a TTY.
//
// Output style follows mupot's refusals: what happened, what to do, who acts.

import readline from "node:readline";

export function makeIo({ input = process.stdin, output = process.stdout, interactive = Boolean(input.isTTY) } = {}) {
  let rl = null;
  const lines = [];
  let waiting = null;
  let closed = false;
  const reader = () => {
    if (rl) return;
    rl = readline.createInterface({ input, terminal: false });
    rl.on("line", (l) => {
      if (waiting) {
        const w = waiting;
        waiting = null;
        w(l);
      } else lines.push(l);
    });
    rl.on("close", () => {
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w(null);
      }
    });
  };
  const nextLine = () => {
    reader();
    if (lines.length) return Promise.resolve(lines.shift());
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => (waiting = resolve));
  };
  const io = {
    interactive,
    say(text = "") {
      output.write(`${text}\n`);
    },
    // Ask one question. Enter keeps the default. Without a terminal and with no more input, the
    // default is taken (or null when there is none), so a script never hangs.
    async ask(question, def = "") {
      output.write(def ? `${question} [${def}]: ` : `${question}: `);
      const line = await nextLine();
      if (line === null) {
        output.write("\n");
        return def || null;
      }
      // Piped answers are not echoed by a terminal: echo them so the transcript reads right.
      if (!interactive) output.write(`${line}\n`);
      const v = line.trim();
      return v === "" ? def || "" : v;
    },
    async confirm(question, def = false) {
      const a = await io.ask(`${question} (${def ? "Y/n" : "y/N"})`, "");
      if (a === null || a === "") return def;
      return /^y(es)?$/i.test(a);
    },
    ok(text) {
      io.say(`  ✓ ${text}`);
    },
    note(text) {
      io.say(`  · ${text}`);
    },
    // A refusal in mupot's shape. `who`: "you" | "your admin" | "your human" | "seatlink".
    fail({ what, todo, who = "you" }) {
      io.say(`  ✗ ${what}`);
      if (todo) io.say(`    What to do: ${todo}`);
      io.say(`    Who acts: ${who}`);
    },
    close() {
      rl?.close();
    },
  };
  return io;
}

// A recording IO for tests: `answers` are consumed in order by ask/confirm.
export function makeTestIo(answers = []) {
  const out = [];
  const queue = [...answers];
  const io = {
    interactive: false,
    out,
    text: () => out.join("\n"),
    say(t = "") {
      out.push(t);
    },
    async ask(q, def = "") {
      out.push(`? ${q}${def ? ` [${def}]` : ""}`);
      if (!queue.length) return def || null;
      const v = String(queue.shift()).trim();
      return v === "" ? def || "" : v;
    },
    async confirm(q, def = false) {
      const a = await io.ask(q);
      if (a === null || a === "") return def;
      return /^y(es)?$/i.test(a);
    },
    ok: (t) => out.push(`  ✓ ${t}`),
    note: (t) => out.push(`  · ${t}`),
    fail({ what, todo, who = "you" }) {
      out.push(`  ✗ ${what}`);
      if (todo) out.push(`    What to do: ${todo}`);
      out.push(`    Who acts: ${who}`);
    },
    close() {},
  };
  return io;
}
