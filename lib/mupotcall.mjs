// One MCP tools/call over HTTP, used by the three outbound paths (orca mail bridge, status
// report, alert spool). The bearer is read from its configured file HERE, at call time, and goes
// only into the Authorization header: never into argv, logs, results or error text.

import { readToken } from "./mupot.mjs";

// Streamable HTTP answers as JSON or as one SSE `data:` frame.
function parseEnvelope(text) {
  const t = text.trimStart();
  if (t.startsWith("{")) return JSON.parse(t);
  const line = t.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : "{}");
}

// The tool payload is JSON text inside result.content[0].text (or structuredContent).
function toolPayload(result) {
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  for (const item of result?.content ?? []) {
    if (!item?.text) continue;
    try {
      return JSON.parse(item.text);
    } catch {
      return { raw: String(item.text).slice(0, 200) };
    }
  }
  return {};
}

// Returns { ok:true, data } | { ok:false, reason }. `reason` is a short machine string; it never
// contains the token and never echoes message text.
export async function callMupotTool({ api, tokenFile, name, args, fetchImpl = fetch, timeoutMs = 10_000 }) {
  const token = readToken(tokenFile);
  if (!token) return { ok: false, reason: "no_token" };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${api.replace(/\/$/, "")}/mcp`, {
      method: "POST",
      signal: ac.signal,
      redirect: "manual", // never carry a bearer through a redirect
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };
    const env = parseEnvelope(await res.text());
    // A 200 is not a success: require a real JSON-RPC result object, or a refusal or a proxy page
    // would read as delivered.
    if (env.error) return { ok: false, reason: "rpc_error" };
    if (!env.result || typeof env.result !== "object" || Array.isArray(env.result)) return { ok: false, reason: "bad_response" };
    const data = toolPayload(env.result);
    if (env.result?.isError || data?.error || data?.ok === false) {
      const code = typeof data?.error === "string" ? data.error : data?.error?.code;
      const reason = typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code) && !code.includes(token) ? code : "tool_error";
      // Refusal bodies can echo credentials or untrusted message text. Callers
      // need a machine reason and status, never the raw server payload.
      const safeData = Number.isInteger(data?.status) && data.status >= 100 && data.status <= 599 ? { status: data.status } : {};
      return { ok: false, reason, data: safeData };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

// `send` with a stable request_id. mupot replays an identical (sender, request_id) as a no-op
// (duplicate:true) and refuses different content under the same id (request_id_conflict).
//
// kind is "ack" on purpose: mupot reads ANY request_id on a message/request as "reply owed", and an
// ack is the one terminal kind that still keeps its request_id for replay-once. Bridged mail and
// alerts are not asking the seat to answer the bridge.
export async function sendMupotMessage({ api, tokenFile, to, body, requestId, fetchImpl }) {
  const r = await callMupotTool({ api, tokenFile, name: "send", args: { to, body, kind: "ack", request_id: requestId }, fetchImpl });
  if (!r.ok) return r;
  // A real send result names the stored row; anything else is not proof a record exists.
  if (typeof r.data?.id !== "string" || !r.data.id) return { ok: false, reason: "bad_response" };
  return r;
}
