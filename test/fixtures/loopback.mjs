// Loaded with --import into an installed Seatlink under test. What it sends to mupot goes to the fake
// on loopback, its stream is fed from there, and nothing else leaves the computer.
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

const { TEST_HUB: hub, TEST_FAST: fast, TEST_REFUSE: refuse } = process.env;

// While the file TEST_REFUSE names exists, the system refuses to start any `orca`.
if (refuse) {
  const real = childProcess.execFile;
  childProcess.execFile = (file, ...rest) => {
    if (path.basename(file) === "orca" && fs.existsSync(refuse)) throw Object.assign(new Error("spawn ETXTBSY"), { code: "ETXTBSY" });
    return real(file, ...rest);
  };
  syncBuiltinESMExports();
}

// Timers of a second and more run this many times faster, and so does the age of the process.
if (Number(fast) > 1) {
  const uptime = process.uptime.bind(process);
  process.uptime = () => uptime() * Number(fast);
  for (const k of ["setTimeout", "setInterval"]) {
    const real = globalThis[k];
    globalThis[k] = (f, ms, ...a) => real(f, ms >= 1000 ? Math.max(20, ms / Number(fast)) : ms, ...a);
  }
}

if (hub) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.origin === "https://mupot.mumega.com") return real(`${hub}/pot${u.pathname}`, { method: init.method, headers: init.headers, body: init.body });
    if (u.hostname === "api.github.com") return new Response("{}", { status: 404 });
    throw new Error(`the test does not let ${u.origin} be called`);
  };
  globalThis.WebSocket = class {
    constructor() { this.listeners = {}; this.seen = 0; setTimeout(() => this.emit("open"), 20); }
    addEventListener(type, f) { (this.listeners[type] ||= []).push(f); }
    emit(type, data) { for (const f of this.listeners[type] ?? []) f({ data }); }
    send(text) {
      if (text === "ping") return void setTimeout(() => this.emit("message", "pong"), 5);
      const { ticket } = JSON.parse(text);
      real(`${hub}/admin/ticket?t=${ticket}`).then((r) => r.json()).then((agents) => {
        this.emit("message", JSON.stringify({ type: "ready", protocol: 1, subscriptions: agents.map((agent) => ({ agent, ok: true })) }));
        this.timer = setInterval(async () => {
          const hints = await real(`${hub}/admin/hints?since=${this.seen}`).then((r) => r.json()).catch(() => []);
          for (const h of hints) if (agents.includes(h.agent)) { this.seen = h.seq; this.emit("message", JSON.stringify({ type: "hint", agent: h.agent, hint: h })); }
        }, 200);
      });
    }
    close() { clearInterval(this.timer); setTimeout(() => this.emit("close"), 5); }
  };
}
