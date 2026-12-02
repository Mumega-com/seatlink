// OAuth credentials belong to the seat's harness. Seatlink never opens its credential store
// or calls /token. The signed host channel is an independent, metadata-only wake authority.
export function seatAuth(spec, fleet = {}) {
  const mode = spec.auth_mode ?? fleet.auth_mode ?? "oauth-harness";
  const transport = fleet.transport ?? (mode === "bearer" ? "sse" : "channel");
  if (!["oauth-harness", "bearer"].includes(mode)) return { mode, transport, error: "unknown_auth_mode" };
  if (!["sse", "channel"].includes(transport)) return { mode, transport, error: "unknown_transport" };
  if (mode === "oauth-harness" && transport !== "channel") {
    return { mode, transport, error: "oauth_harness_requires_channel" };
  }
  return { mode, transport, error: null };
}
