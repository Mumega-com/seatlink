// The running service and the plugin ask the `orca` on their PATH once whether it is Orca, before
// anything else is started with it: the GNOME screen reader has the same name and starts speaking on
// words it does not know. Until the answer is Orca's, every call gets what a closed Orca gives, so
// waiting mail stays waiting; the question is put again every few minutes.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { allOnPath, answersLikeOrca, ORCA_PROBE_MS } from "./setup/service-install.mjs";
import { runCommand } from "./setup/version.mjs";

export const ORCA_RETRY_MS = 3 * 60_000;
const FIX = "run `seatlink service install` in a terminal inside Orca";

export function makeOrcaGate({ cli, env = process.env, run = runCommand, exec = execFile, log = () => {}, now = () => Date.now(), retryMs = ORCA_RETRY_MS, fsImpl = fs }) {
  let good = null;
  let problem = null;
  let asking = null;
  let askedAt = -Infinity;

  const say = (text) => {
    if (text !== problem) log(text);
    problem = text;
  };

  // Never rejects: a start the system refuses (the file is just being written, no memory) is no
  // answer this time, and the question is put again after the usual time.
  async function ask() {
    let file = cli;
    const refused = (code) => say(`orca at ${file} could not be started (${code}); asking again in a few minutes`);
    try {
      // A full path (resolveOrcaCli() found one) is that file; a bare name is the first one on PATH.
      file = path.isAbsolute(cli) ? (fsImpl.existsSync(cli) ? cli : null) : allOnPath(cli, env.PATH, fsImpl)[0];
      if (!file) return say(`there is no orca on the service's PATH; ${FIX}`);
      const answer = await run(file, ["bot", "list", "--help"], { timeoutMs: ORCA_PROBE_MS, killSignal: "SIGKILL" });
      // A system error in place of an exit code, and nothing said: it never ran.
      if (!answer.stdout && typeof answer.code === "string" && answer.code !== "ETIMEDOUT") return refused(answer.code);
      if (!answersLikeOrca(answer.stdout)) return say(`the orca on the service's PATH is not Orca: ${file}; ${FIX}`);
      good = file;
      if (problem) log(`Orca answers at ${file}: going on`);
      problem = null;
    } catch (e) {
      refused(e.code ?? e.name);
    }
  }

  // The full path of Orca, or null. Once it is Orca it is not asked again.
  async function orca() {
    if (good) return good;
    if (!asking && now() - askedAt >= retryMs) {
      askedAt = now();
      asking = ask().finally(() => { asking = null; });
    }
    await asking;
    return good;
  }

  const closed = () => JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "Orca is not available" } });

  return {
    orca,
    problem: () => problem,
    // In place of runCommand for `orca`.
    run: async (_cmd, args, opts) => {
      const file = await orca();
      if (!file) return { ok: false, code: 1, stdout: closed(), stderr: "" };
      try {
        return await run(file, args, opts);
      } catch (e) {
        return { ok: false, code: e.code ?? 1, stdout: "", stderr: "" };
      }
    },
    // In place of execFile for makeOrca().
    exec: (_cmd, args, opts, done) => {
      orca().then((file) => {
        if (!file) return done(Object.assign(new Error("Orca is not available"), { code: 1 }), closed(), "");
        try {
          exec(file, args, opts, done);
        } catch (e) {
          done(e, "", "");
        }
      });
    },
  };
}
