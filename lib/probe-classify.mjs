// Classify idle-probe failures so logs and recovery match evidence.
//
// Outcomes used by the headless probe:
//   timeout               — wait expired with proven evidence (code/message/killed metadata)
//   missing_handle        — terminal-specific absence against a validated inventory
//   permission_denied     — FORBIDDEN / permission failures (not a missing handle)
//   stale_handle          — validated list proves handle gone while same stable tab/leaf exists
//   incomplete_inventory  — empty / non-array terminal list (not positive absence)
//   malformed_inventory   — non-empty list whose records lack usable handle identity
//   busy_deferred         — isIdle returned false (not an error path)
//   unknown               — cannot prove; optional reason timeout_unproven when deadline
//                           provenance was dropped by the adapter

/** Strip echoed CLI flags so `--timeout-ms N` is never timeout evidence. */
export function stripEchoedTimeoutFlags(msg) {
  return String(msg ?? "").replace(/--timeout-ms(?:\s*=\s*|\s+)\S+/gi, "");
}

export function hasStablePaneId(x) {
  return typeof x?.tabId === "string" && x.tabId.length > 0 && typeof x?.leafId === "string" && x.leafId.length > 0;
}

export function isValidTerminalRecord(t) {
  return Boolean(t && typeof t === "object" && typeof t.handle === "string" && t.handle.length > 0);
}

/** True when makeOrca (or similar) dropped killed/signal and left only a Command-failed shell. */
export function isLostExecDeadlineProvenance(err, strippedMsg = stripEchoedTimeoutFlags(err?.message ?? "")) {
  const code = err?.code;
  // A concrete exit code (e.g. 7) or named code is not a lost-deadline shape.
  if (code != null && code !== "") return false;
  // If the wrapper preserved native deadline metadata, this is not "lost".
  if (err?.killed === true || err?.signal) return false;
  return /\bCommand failed:/i.test(strippedMsg);
}

/**
 * @returns {{ kind: string, reason?: string }}
 */
export function classifyIdleProbeFailure(err) {
  const raw = String(err?.message ?? err ?? "");
  const code = String(err?.code ?? "");
  const msg = stripEchoedTimeoutFlags(raw);

  // Proven timeout: structured codes, wait body, or preserved killed/signal metadata.
  if (code === "ETIMEDOUT" || /^timeout$/i.test(code)) return { kind: "timeout" };
  if (err?.killed === true || err?.signal === "SIGTERM") return { kind: "timeout" };
  if (/:\s*timeout\s*$/i.test(msg) || /\btimed?\s+out\b/i.test(msg)) return { kind: "timeout" };

  // Authorization / permission is its own class — never missing_handle.
  if (
    code === "FORBIDDEN" ||
    /\brequired permission\b/i.test(msg) ||
    /\bpermission missing\b/i.test(msg) ||
    /\bforbidden\b/i.test(msg) ||
    /\bunauthorized\b/i.test(msg) ||
    /\baccess denied\b/i.test(msg)
  ) {
    return { kind: "permission_denied" };
  }

  // Terminal-identity absence only (structured code or terminal-subject wording).
  if (
    /^(TERMINAL_)?NOT_FOUND$/i.test(code) ||
    /\bunknown terminal\b/i.test(msg) ||
    /\bterminal not found\b/i.test(msg) ||
    /\binvalid terminal\b/i.test(msg) ||
    /\bno such terminal\b/i.test(msg)
  ) {
    return { kind: "missing_handle" };
  }

  // Real exec deadline whose killed/signal/code provenance was dropped — never a proven timeout.
  if (isLostExecDeadlineProvenance(err, msg)) {
    return { kind: "unknown", reason: "timeout_unproven" };
  }

  return { kind: "unknown" };
}

/** @param {unknown} err @returns {string} */
export function classifyIdleProbeError(err) {
  return classifyIdleProbeFailure(err).kind;
}

/**
 * Positive proof only against a validated terminal inventory.
 * @returns {"alive"|"stale_handle"|"missing_handle"|"incomplete_inventory"|"malformed_inventory"|"unknown"}
 */
export async function proveHandleState(orca, target) {
  if (!target?.handle || !orca?.listTerminals) return "unknown";
  let terminals;
  try {
    terminals = await orca.listTerminals(target.worktreeId);
  } catch {
    return "unknown";
  }
  if (!Array.isArray(terminals) || terminals.length === 0) return "incomplete_inventory";

  const valid = terminals.filter(isValidTerminalRecord);
  // Any invalid record poisons absence proof (e.g. [{}] alone, or mixed with valid rows).
  // Dropping unknowns then proving missing_handle from the remainder is not allowed.
  if (valid.length !== terminals.length) return "malformed_inventory";

  const byHandle = valid.find((t) => t.handle === target.handle);
  if (byHandle) return "alive";

  if (!hasStablePaneId(target)) return "unknown";

  const byPane = valid.find(
    (t) => hasStablePaneId(t) && t.tabId === target.tabId && t.leafId === target.leafId,
  );
  if (byPane?.handle) return "stale_handle";

  return "missing_handle";
}

/** Log line for a classified probe failure (never labels timeout as stale). */
export function formatProbeFailureLog(seat, kind, detail, reason) {
  const d = detail ? ` (${detail})` : "";
  const r = reason ? ` reason=${reason}` : "";
  switch (kind) {
    case "timeout":
      return `${seat}: idle probe timeout${d}; leaving mail pending`;
    case "busy_deferred":
      return `${seat}: idle probe busy-deferred${d}; leaving mail pending`;
    case "permission_denied":
      return `${seat}: idle probe permission_denied${d}; leaving mail pending`;
    case "incomplete_inventory":
      return `${seat}: idle probe incomplete_inventory${d}; leaving mail pending`;
    case "malformed_inventory":
      return `${seat}: idle probe malformed_inventory${d}; leaving mail pending`;
    case "missing_handle":
      return `${seat}: idle probe missing handle${d}`;
    case "stale_handle":
      return `${seat}: idle probe stale handle proven${d}`;
    default:
      return `${seat}: idle probe failed${d}; class=unknown${r}`;
  }
}

/** Classes that may attempt a single rebind recovery. */
export function mayRebindProbeClass(kind) {
  return kind === "missing_handle" || kind === "stale_handle";
}
