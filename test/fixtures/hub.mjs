// A stand-in mupot over HTTP for a real service program (run with fixtures/loopback.mjs): the fake
// approval door, the channel's ticket door and its hints.
import crypto from "node:crypto";
import http from "node:http";
import { approvalServer } from "./approval-server.mjs";
import { aid } from "./computer.mjs";

export const HOST_ID = "11111111-2222-4333-8444-555555555555";
const AGENT = aid(1);

// `granted`: allowed from the start. `ticketMs`: how long the ticket door takes. `ticketNo`: the
// channel refuses these for good, whatever whoami lists. `ticketNoOnce`: refused at the first ticket only.
// `usageDoor`: how the usage door answers ({ status, body }, or { hang: true } for never).
export async function mupot(x, { granted: already = [], ticketMs = 0, ticketNo = [], ticketNoOnce = [], usageDoor = {} } = {}) {
  const pot = approvalServer({ tenant: "mumega", publicOrigin: "https://mupot.mumega.com", allowAddBots: true });
  pot.register(x, HOST_ID);
  const hints = [];
  const tickets = {};
  const granted = new Set();
  const asked = [];
  const usage = []; // the envelopes of usage reports
  const links = []; // the request id mupot answered each approval request with
  const allow = (agent, name) => { granted.add(agent); pot.whoami.grant(HOST_ID, { agent_id: agent, slug: name.toLowerCase(), name, runtime: "claude-code", orca_bot_id: null }); };
  for (const [agent, name] of already) allow(agent, name);
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const u = new URL(req.url, "http://hub");
    const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === "/admin/ticket") return json(tickets[u.searchParams.get("t")] ?? []);
    if (u.pathname === "/admin/hints") return json(hints.filter((h) => h.seq > Number(u.searchParams.get("since"))));
    if (u.pathname === "/pot/api/fleet/events/ticket") {
      const { agents } = JSON.parse(body);
      await new Promise((r) => setTimeout(r, ticketMs));
      const once = new Set(ticketNoOnce.splice(0));
      const ok = agents.filter((a) => granted.has(a) && !ticketNo.includes(a) && !once.has(a));
      const ticket = `tk-${crypto.randomUUID()}`;
      tickets[ticket] = ok;
      return json({ ticket, agents: ok, refused: agents.filter((a) => !ok.includes(a)).map((agent) => ({ agent, reason: "not_granted" })) });
    }
    if (u.pathname === "/pot/api/fleet/usage") {
      usage.push(JSON.parse(body));
      if (usageDoor.hang) return;
      res.writeHead(usageDoor.status ?? 200, { "content-type": "application/json" });
      return void res.end(JSON.stringify(usageDoor.body ?? { ok: true, stored: true }));
    }
    if (!u.pathname.startsWith("/pot/")) return void res.writeHead(404).end();
    if (u.pathname.endsWith("approval-request")) asked.push(JSON.parse(body).bots);
    const r = await pot.fetchImpl(`https://mupot.mumega.com${u.pathname.slice(4)}`, { method: req.method, headers: req.headers, body });
    const answer = await r.text();
    if (u.pathname.endsWith("approval-request")) links.push(JSON.parse(answer).request_id);
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(answer);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    asked,
    usage,
    links,
    // Set up wake, Confirm, on the bot's page.
    approve: () => allow(AGENT, "Alpha"),
    allow,
    sendMail: () => hints.push({ id: `m-${hints.length + 1}`, seq: hints.length + 1, agent: AGENT, kind: "message", from_agent: "someone", created_at: new Date().toISOString() }),
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
