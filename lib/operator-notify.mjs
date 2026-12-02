// A deliberately tiny boundary around the one approved human-notification script. Which script:
// the "operator_notify_script" config key (lib/local-paths.mjs). It must print
// "<its file name without .sh>: delivered, message_id <n>".
// Callers own idempotency and durable claims; this wrapper only proves that this invocation's
// transport returned its explicit delivery marker. `execFileImpl` uses Node's execFile callback
// shape: (file, args, options, callback(error, stdout, stderr)).

import { execFile } from "node:child_process";
import { resolveNotifyScript, deliveredMarker, notifyScriptProblem } from "./local-paths.mjs";

// Without a config: the neutral default (~/scripts/seatlink-notify.sh).
export const DEFAULT_OPERATOR_NOTIFY_SCRIPT = resolveNotifyScript();
export const OPERATOR_NOTIFY_TIMEOUT_MS = 15_000;
export const MAX_OPERATOR_NOTIFY_BODY_CHARS = 2_000;
// `checkScript` runs right before every execution, so a script swapped for a foreign or
// group-writable file is refused then, not only at startup.
export function makeOperatorNotifier({ execFileImpl = execFile, script = DEFAULT_OPERATOR_NOTIFY_SCRIPT, checkScript = notifyScriptProblem } = {}) {
  const DELIVERED = deliveredMarker(script);
  return async ({ key, body } = {}) => {
    if (!script || checkScript(script)) return { ok: false };
    // key is intentionally not passed to the script: it belongs to the caller's durable claim.
    if (typeof key !== "string" || !key || typeof body !== "string" || body.length > MAX_OPERATOR_NOTIFY_BODY_CHARS) return { ok: false };
    try {
      const stdout = await new Promise((resolve, reject) => {
        execFileImpl(script, [body], { timeout: OPERATOR_NOTIFY_TIMEOUT_MS, encoding: "utf8", shell: false }, (error, result) => {
          if (error) reject(error);
          else resolve(String(result ?? ""));
        });
      });
      return { ok: DELIVERED.test(stdout) };
    } catch {
      // Do not expose script output or failures: they may carry transport implementation details.
      return { ok: false };
    }
  };
}

export const notifyOperator = makeOperatorNotifier();
