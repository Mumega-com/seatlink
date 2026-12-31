// `seatlink update`: install the newest release over this one, then restart the service.
//
// Only an npm-installed package updates itself. A git checkout (a server or a developer running
// from a clone) is never touched: it is updated with git by whoever owns it, and its running
// service is left alone.
//
// The release tarball comes only from github.com/Mumega-com/seatlink release downloads (every
// redirect hop is checked against GitHub's download hosts). It is downloaded to a private temp
// folder and installed only if its sha256 equals the digest GitHub publishes for that asset (no
// digest, no install) and it is mupot-seatlink at exactly the expected version. Then
// `npm install -g --ignore-scripts <file>`: a package's install scripts never run. What this
// proves: the bytes are the ones attached to that GitHub release. It is not a signature, and it
// trusts the repository's maintainers and GitHub.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PLUGIN_DIR } from "../config-file.mjs";
import { PACKAGE_ROOT, MAX_TARBALL_BYTES, DOWNLOAD_HOSTS, RELEASES_API, compareSemver, currentVersion, installKind, latestRelease, runCommand, tarballName, RELEASE_REACH_HELP } from "./version.mjs";

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

// Plain-words version line for `seatlink version` and `seatlink doctor`.
export async function versionCheck({ fetchImpl = globalThis.fetch, api = RELEASES_API, current = currentVersion() } = {}) {
  const r = await latestRelease({ fetchImpl, api });
  if (!r.ok) return { ok: false, current, reason: r.reason, todo: RELEASE_REACH_HELP[r.reason] };
  const cmp = compareSemver(current, r.latest);
  return { ok: true, current, latest: r.latest, url: r.url, sha256: r.sha256, behind: cmp < 0, ahead: cmp > 0 };
}

// The package.json inside a release tarball (`npm pack` output), read with tar without unpacking.
export async function tarballVersion(file, { run = runCommand } = {}) {
  const r = await run("tar", ["-xzOf", file, "package/package.json"]);
  if (!r.ok) return null;
  try {
    const pkg = JSON.parse(r.stdout);
    return pkg?.name === "mupot-seatlink" && typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

// Downloads one release tarball into a new 0700 temp folder. { ok, file, dir } or { ok:false, reason }.
const allowedHop = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && DOWNLOAD_HOSTS.has(x.hostname) && !x.username && !x.password && (x.port === "" || x.port === "443");
  } catch {
    return false;
  }
};

export async function downloadRelease({ url, sha256, version, fetchImpl = globalThis.fetch, tmpRoot = os.tmpdir(), timeoutMs = 120_000 }) {
  if (!/^[0-9a-f]{64}$/.test(String(sha256 ?? ""))) return { ok: false, reason: "no_checksum" };
  let res;
  let at = url;
  try {
    for (let hop = 0; ; hop++) {
      if (!allowedHop(at)) return { ok: false, reason: "untrusted_host" };
      res = await fetchImpl(at, { redirect: "manual", headers: { "User-Agent": "mupot-seatlink" }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status < 300 || res.status >= 400) break;
      if (hop >= 5) return { ok: false, reason: "too_many_redirects" };
      const next = res.headers?.get?.("location");
      if (!next) return { ok: false, reason: "download_failed" };
      at = new URL(next, at).href;
    }
  } catch {
    return { ok: false, reason: "download_failed" };
  }
  if (!res.ok) return { ok: false, reason: `download_http_${res.status}` };
  if (Number(res.headers?.get?.("content-length") ?? 0) > MAX_TARBALL_BYTES) return { ok: false, reason: "too_large" };
  let buf;
  try {
    buf = Buffer.from(await res.arrayBuffer());
  } catch {
    return { ok: false, reason: "download_failed" };
  }
  if (buf.length === 0 || buf.length > MAX_TARBALL_BYTES) return { ok: false, reason: "too_large" };
  if (crypto.createHash("sha256").update(buf).digest("hex") !== sha256) return { ok: false, reason: "checksum_mismatch" };
  const dir = fs.mkdtempSync(path.join(tmpRoot, "seatlink-update-"));
  const file = path.join(dir, tarballName(version));
  fs.writeFileSync(file, buf, { mode: 0o600, flag: "wx" });
  return { ok: true, file, dir };
}

const DOWNLOAD_WORDS = {
  no_checksum: "GitHub publishes no sha256 for this release file, so seatlink will not install it.",
  untrusted_host: "The download pointed outside GitHub's release downloads, so it was stopped.",
  checksum_mismatch: "The downloaded file does not match the checksum GitHub published for it, so it was not installed.",
  too_large: "The downloaded file is not the size a seatlink release is, so it was not installed.",
};

export async function update({
  io,
  check = false,
  yes = false,
  file = null, // a release tarball you already have
  sha256 = null, // required with `file`: the sha256 from that release's page
  run = runCommand,
  fetchImpl = globalThis.fetch,
  api = RELEASES_API,
  root = PACKAGE_ROOT,
  home = os.homedir(),
  kind = installKind(root),
  current = currentVersion(),
  npm = "npm",
  tmpRoot = os.tmpdir(),
  postUpdate, // async (fromVersion) => { ok, code } — runs the NEW code's post-update step
  serviceState = null, // async () => serviceStatus(): is the service running now?
  signals = process,
}) {
  let v;
  if (file) {
    const want = String(sha256 ?? "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(want)) {
      io.fail({ what: "With --file, seatlink needs the file's sha256 to check it against.", todo: "Copy the sha256 shown for that file on its GitHub release page, then run: seatlink update --file <file> --sha256 <sha256>", who: "you" });
      return 1;
    }
    let got = null;
    try {
      got = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    } catch {
      got = null;
    }
    if (got !== want) {
      io.fail({ what: `${file} does not match that sha256${got ? "" : " (it could not be read)"}, so nothing was installed.`, todo: "Download the file again from the GitHub release and compare the sha256 shown there.", who: "you" });
      return 1;
    }
    const fv = await tarballVersion(file, { run });
    if (!fv) {
      io.fail({ what: `${file} is not a seatlink release tarball.`, todo: "Use the mupot-seatlink-X.Y.Z.tgz file from a seatlink GitHub release.", who: "you" });
      return 1;
    }
    const cmp = compareSemver(current, fv);
    v = { ok: true, current, latest: fv, behind: cmp < 0, ahead: cmp > 0 };
  } else v = await versionCheck({ fetchImpl, api, current });
  if (!v.ok) {
    io.fail({ what: `Could not check for a newer seatlink (${v.reason}).`, todo: v.todo, who: "you" });
    return 1;
  }
  if (!v.behind) {
    io.ok(`You have seatlink ${current}${v.ahead ? ` (newer than ${file ? "that tarball" : "the latest release"}, ${v.latest})` : file ? ", the same as that tarball" : ", the latest release"}.`);
    return 0;
  }
  io.say(`  A newer seatlink is out: ${v.latest} (you have ${current}). What changed: CHANGELOG.md, or the GitHub release notes for v${v.latest}.`);
  if (check) {
    io.say("  To update, run: seatlink update");
    return 0;
  }
  if (kind === "checkout") {
    io.fail({
      what: `This seatlink is a git checkout (${root}), so it does not update itself.`,
      todo: `Update it with git (\`git -C ${root} pull\`, or check out the tag v${v.latest}), then restart whatever runs it.`,
      who: "whoever owns this checkout",
    });
    return 1;
  }
  // npm installs into its own global folder. If that is not where this seatlink lives (for example
  // another Node version is active), installing would leave this copy, and its service, old.
  // The one-line installer puts seatlink in a folder of its own when npm's global one cannot be
  // written to (scripts/install.template.sh): that installation is updated where it is.
  const own = path.join(home, ".local", "share", "seatlink");
  const at = real(root).startsWith(real(own) + path.sep) ? ["--prefix", own] : [];
  const g = await run(npm, ["root", "-g", ...at]);
  if (!g.ok) {
    io.fail({ what: "Could not run npm.", todo: "Make sure the Node you installed seatlink with is on your PATH (`node --version` should say 22 or later), then try again.", who: "you" });
    return 1;
  }
  const globalRoot = real(g.stdout.trim());
  if (!real(root).startsWith(globalRoot + path.sep)) {
    io.fail({
      what: `npm installs to ${globalRoot}, but this seatlink lives in ${real(root)}.`,
      todo: "Switch to the Node version you installed seatlink with (for example `nvm use`), then run `seatlink update` again.",
      who: "you",
    });
    return 1;
  }
  if (!yes && !(await io.confirm(`Update seatlink ${current} → ${v.latest} now?`, true))) {
    io.say("  Nothing changed.");
    return 0;
  }
  let tgz = file ? path.resolve(file) : null;
  let tmpDir = null;
  // The way back: the installed package, packed before anything is changed.
  const back = fs.mkdtempSync(path.join(tmpRoot, "seatlink-back-"));
  const packed = await run(npm, ["pack", real(root), "--ignore-scripts", "--pack-destination", back], { timeoutMs: 60_000 });
  const old = packed.ok ? path.join(back, tarballName(current)) : null;
  const way = old && fs.existsSync(old) ? old : null;
  let keep = false; // the way back stays on disk when it was needed and did not work
  try {
    if (!tgz) {
      io.say(`  Downloading ${tarballName(v.latest)} from the GitHub release (checking its sha256)...`);
      const d = await downloadRelease({ url: v.url, sha256: v.sha256, version: v.latest, fetchImpl, tmpRoot });
      if (!d.ok) {
        io.fail({ what: DOWNLOAD_WORDS[d.reason] ?? `The download failed (${d.reason}).`, todo: `Your seatlink ${current} is unchanged and still running. Try again later.`, who: "you" });
        return 1;
      }
      tgz = d.file;
      tmpDir = d.dir;
      if ((await tarballVersion(tgz, { run })) !== v.latest) {
        io.fail({ what: `The downloaded file is not mupot-seatlink ${v.latest}, so it was not installed.`, todo: `Your seatlink ${current} is unchanged. Tell the seatlink maintainers.`, who: "seatlink maintainers" });
        return 1;
      }
    }
    io.say(`  Running: npm install -g --ignore-scripts ${tgz}`);
    const r = await run(npm, ["install", "-g", "--ignore-scripts", ...at, tgz], { timeoutMs: 10 * 60_000 });
    if (!r.ok) {
      io.fail({
        what: `npm reported a failure installing ${v.latest}: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ").slice(0, 400)}. The installed copy may be unchanged or partly replaced, and the service was not restarted.`,
        todo: `Run \`seatlink version\` and \`seatlink doctor\`. If seatlink is broken, reinstall ${current}: download mupot-seatlink-${current}.tgz from its GitHub release and run \`npm install -g --ignore-scripts ./mupot-seatlink-${current}.tgz\`. Check that npm can write to ${globalRoot}.`,
        who: "you",
      });
      return 1;
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
    io.ok(`Installed seatlink ${v.latest}.`);
    if (!postUpdate) return 0;
    // From here a Ctrl-C must not leave the service off; the step that starts it says what it does.
    const onInt = () => {};
    signals.on("SIGINT", onInt);
    try {
      const p = await postUpdate(current);
      if (p?.ok) {
        const st = await serviceState?.();
        if (st?.installed && st.owned) io.ok(`seatlink ${v.latest} is running: bots are being woken.`);
        return 0;
      }
      let version = v.latest;
      let last = p?.code;
      // 130: the person stopped it with a second Ctrl-C. Nothing more is started behind their back.
      if (p?.code !== 130) {
        io.say(`  seatlink ${v.latest} could not be started. ${way ? `Putting ${current} back...` : `No copy of ${current} could be made before the update, so it cannot be put back.`}`);
        if (way) {
          const undo = await run(npm, ["install", "-g", "--ignore-scripts", ...at, way], { timeoutMs: 10 * 60_000 });
          if (undo.ok) {
            version = current;
            last = (await postUpdate(v.latest))?.code;
          } else {
            keep = true;
            io.say(`  npm could not put ${current} back. Its package is kept at ${way}.`);
          }
        }
      }
      io.fail(await endWords(serviceState, version, v.latest, last));
      return 1;
    } finally {
      signals.off("SIGINT", onInt);
    }
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (!keep) fs.rmSync(back, { recursive: true, force: true });
  }
}

// The last lines of an update that failed: what is installed, whether bots are woken, one command.
async function endWords(serviceState, version, wanted, code) {
  const what = code === 130 ? `You stopped the update before the background service was started; seatlink ${version} is installed.` : `The update to ${wanted} did not work; seatlink ${version} is installed.`;
  // 3: not started (cli/_post-update). 130: stopped by hand before it was started.
  const st = code === 3 || code === 130 ? { installed: true, owned: true, state: "stopped" } : await serviceState?.();
  if (st?.running) return { what: `${what} The background service is running: bots are being woken.`, todo: "Run: seatlink doctor", who: "you" };
  if (st && !st.installed) return { what: `${what} No background service is installed.`, todo: "Run: seatlink doctor", who: "you" };
  if (st?.owned && st.state === "stopped") return { what: `${what} The background service is not running: NO bot is being woken now.`, todo: "Run: seatlink service restart", who: "you" };
  return { what: `${what} Seatlink cannot tell whether bots are being woken.`, todo: "Run: seatlink service status", who: "you" };
}

// Runs inside the NEW version after `npm install -g`: re-reads the config (refusing one it cannot
// read), re-renders the service file for the new code, and restarts the service if it is installed.
export function postUpdateArgs(fromVersion) {
  return [path.join(PLUGIN_DIR, "cli", "seatlink.mjs"), "_post-update", "--from", fromVersion];
}
