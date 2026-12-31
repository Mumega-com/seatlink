// Which seatlink this is, how it was installed, and which release is newest.
//
// A release is the git tag `vX.Y.Z` on github.com/Mumega-com/seatlink plus a GitHub release that carries the npm tarball
// `mupot-seatlink-X.Y.Z.tgz` (made by `npm pack`). The newest one is read from the public GitHub
// releases API. Installs and updates go through a downloaded tarball on purpose: npm 12 refuses
// git and remote-URL installs by default (allow-git / allow-remote = none), and a local file
// installs the same way on every npm version.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PLUGIN_DIR } from "../config-file.mjs";

// The package is this one folder (package.json sits next to orca-plugin.json).
export const PACKAGE_ROOT = PLUGIN_DIR;
export const TAG_PREFIX = "v";
export const DEFAULT_REPO = "Mumega-com/seatlink";
export const MAX_TARBALL_BYTES = 10 * 1024 * 1024;

export function currentVersion(dir = PLUGIN_DIR) {
  return JSON.parse(fs.readFileSync(path.join(dir, "orca-plugin.json"), "utf8")).version;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
export function parseSemver(v) {
  const m = SEMVER.exec(String(v ?? "").trim());
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? null } : null;
}

// -1, 0, 1. A prerelease sorts below its release. Unparseable versions sort lowest.
export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return !x && !y ? 0 : x ? 1 : -1;
  for (const k of ["major", "minor", "patch"]) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

// Pinned: releases come only from this repository, and the package file only from its GitHub
// release downloads. No environment variable retargets either (tests inject `api`).
export const RELEASES_API = `https://api.github.com/repos/${DEFAULT_REPO}/releases?per_page=100`;
export const DOWNLOAD_PREFIX = `https://github.com/${DEFAULT_REPO}/releases/download/`;
// Hosts a release download may redirect through (GitHub serves assets from its CDN).
export const DOWNLOAD_HOSTS = new Set(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
export const tarballName = (version) => `mupot-seatlink-${version}.tgz`;

// "package": installed by npm (it lives inside a node_modules folder). Anything else is a
// "checkout" — a clone, or a folder inside a bigger repo — and is never updated by `seatlink update`.
export function installKind(root = PACKAGE_ROOT, realpath = fs.realpathSync) {
  let p = root;
  try {
    p = realpath(root);
  } catch {
    // keep the path as given
  }
  return p.split(path.sep).includes("node_modules") ? "package" : "checkout";
}

export function runCommand(cmd, args, { timeoutMs = 20_000, env = process.env, cwd, killSignal, onOutput } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, killSignal, env, cwd, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      // A timeout is never reported as an exit code (1 can mean "no match" to the caller).
      const code = !err ? 0 : err.killed || err.signal ? "ETIMEDOUT" : err.code ?? 1;
      resolve({ ok: !err, code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
    if (onOutput) for (const s of [child.stdout, child.stderr]) s?.on("data", (d) => onOutput(String(d)));
  });
}

// Pure: the newest published, non-prerelease seatlink release with its tarball asset, from the
// GitHub releases list. Drafts, prereleases, other tags and releases without the tarball are skipped.
export function newestRelease(list) {
  let best = null;
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || r.draft || r.prerelease || typeof r.tag_name !== "string" || !r.tag_name.startsWith(TAG_PREFIX)) continue;
    const version = r.tag_name.slice(TAG_PREFIX.length);
    const p = parseSemver(version);
    if (!p || p.pre) continue;
    const url = `${DOWNLOAD_PREFIX}${r.tag_name}/${tarballName(version)}`;
    const asset = (r.assets ?? []).find((a) => a?.name === tarballName(version) && a.browser_download_url === url);
    if (!asset) continue;
    if (best && compareSemver(version, best.version) <= 0) continue;
    const digest = typeof asset.digest === "string" && /^sha256:[0-9a-fA-F]{64}$/.test(asset.digest) ? asset.digest.slice(7).toLowerCase() : null;
    best = { version, url: asset.browser_download_url, sha256: digest, size: Number.isFinite(asset.size) ? asset.size : null };
  }
  return best;
}

// { ok: true, latest, url, sha256 } or { ok: false, reason } — never throws.
export async function latestRelease({ fetchImpl = globalThis.fetch, api = RELEASES_API, timeoutMs = 15_000 } = {}) {
  let res;
  try {
    res = await fetchImpl(api, { headers: { Accept: "application/vnd.github+json", "User-Agent": "mupot-seatlink" }, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (res.status === 403 || res.status === 429) return { ok: false, reason: "rate_limited" };
  if (!res.ok) return { ok: false, reason: res.status === 404 ? "no_repo" : "unreachable" };
  let list;
  try {
    list = await res.json();
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  const best = newestRelease(list);
  return best ? { ok: true, latest: best.version, url: best.url, sha256: best.sha256, size: best.size } : { ok: false, reason: "no_releases" };
}

export const RELEASE_REACH_HELP = {
  unreachable: "Seatlink could not read the release list. Check your internet connection, then try again.",
  rate_limited: "GitHub is limiting requests from your network for now. Try again in an hour.",
  no_repo: "The release list was not found. Check https://github.com/Mumega-com/seatlink/releases in a browser.",
  no_releases: "There is no seatlink release with a package file yet. Ask the seatlink maintainers.",
};
