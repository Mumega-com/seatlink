// `npm run release:check` on a copy of this folder, with git tags of its own and a fake npm.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { checkInstall, renderInstall } from "../scripts/install-script.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const FAKE_NPM = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const name = pkg.name + "-" + pkg.version + ".tgz";
const files = ["cli/seatlink.mjs", "run-headless.mjs", "README.md", "CHANGELOG.md", "LICENSE", "package.json"];
if (!args.includes("--dry-run")) {
  const d = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "p-"));
  for (const f of files) fs.cpSync(f, path.join(d, "package", f));
  execFileSync("tar", ["-czf", path.join(args[args.indexOf("--pack-destination") + 1], name), "-C", d, "package"]);
  fs.rmSync(d, { recursive: true });
}
console.log(JSON.stringify([{ filename: name, files: files.map((f) => ({ path: f })) }]));
`;

function copy({ version = "9.9.9", changelog = `## [${version}] — 2026-01-01`, tags = [] } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-release-"));
  const repo = path.join(d, "repo");
  for (const f of ["scripts", "lib", "cli", "package.json", "orca-plugin.json", "run-headless.mjs", "README.md", "LICENSE", ".gitignore"]) fs.cpSync(path.join(ROOT, f), path.join(repo, f), { recursive: true });
  for (const f of ["package.json", "orca-plugin.json"]) {
    const j = JSON.parse(fs.readFileSync(path.join(repo, f), "utf8"));
    fs.writeFileSync(path.join(repo, f), JSON.stringify({ ...j, version }));
  }
  fs.writeFileSync(path.join(repo, "CHANGELOG.md"), `# Changelog\n\n## [Unreleased]\n\n${changelog}\n\nWords.\n`);
  const bin = path.join(d, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "npm"), FAKE_NPM, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: d, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo, env, stdio: "pipe" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "x");
  for (const t of tags) git("tag", t);
  const check = (...args) => spawnSync(process.execPath, ["scripts/release-check.mjs", ...args], { cwd: repo, env, encoding: "utf8" });
  return { repo, check, dist: path.join(repo, "dist"), git };
}

test("a version that is not released: the three files, checked, and the command that attaches them", () => {
  const c = copy({ tags: ["v9.9.8"] });
  const r = c.check();
  assert.equal(r.status, 0, r.stderr);
  const tgz = fs.readFileSync(path.join(c.dist, "mupot-seatlink-9.9.9.tgz"));
  const sum = crypto.createHash("sha256").update(tgz).digest("hex");
  assert.equal(fs.readFileSync(path.join(c.dist, "mupot-seatlink-9.9.9.tgz.sha256"), "utf8"), `${sum}  mupot-seatlink-9.9.9.tgz\n`);
  const sh = fs.readFileSync(path.join(c.dist, "install.sh"), "utf8");
  assert.match(sh, /VERSION='9\.9\.9'/);
  assert.ok(sh.includes(`SHA256='${sum}'`));
  assert.match(r.stdout, /gh release create v9\.9\.9 dist\/mupot-seatlink-9\.9\.9\.tgz dist\/mupot-seatlink-9\.9\.9\.tgz\.sha256 dist\/install\.sh /);
  // The files are left out of git, so a second check still passes.
  assert.equal(c.check().status, 0);
});

test("a version with a tag is released already: it fails and makes nothing", () => {
  const c = copy({ tags: ["v9.9.9"] });
  const r = c.check();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /9\.9\.9 is released already \(git tag v9\.9\.9\)/);
  assert.ok(!fs.existsSync(c.dist));
});

test("no CHANGELOG section for the version: it fails", () => {
  const r = copy({ changelog: "## [9.9.8] — 2026-01-01" }).check();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /CHANGELOG\.md has no section for 9\.9\.9/);
});

test("--unreleased checks the rest, makes the files and prints no command to publish", () => {
  const c = copy({ tags: ["v9.9.9"], changelog: "## [9.9.8] — 2026-01-01" });
  const r = c.check("--unreleased");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Not a release/);
  assert.doesNotMatch(r.stdout, /gh release|git tag/);
  assert.ok(fs.existsSync(path.join(c.dist, "install.sh")));
  fs.writeFileSync(path.join(c.repo, "README.md"), "changed");
  assert.equal(c.check("--unreleased").status, 1, "the other checks still hold");
});

test("an install.sh that does not carry the version and the sum of the package is refused", () => {
  const sum = "a".repeat(64);
  const sh = renderInstall({ version: "1.2.3", sha256: sum });
  assert.deepEqual(checkInstall(sh, { version: "1.2.3", sha256: sum }), []);
  assert.equal(checkInstall(sh, { version: "1.2.4", sha256: sum }).length, 1);
  assert.equal(checkInstall(sh, { version: "1.2.3", sha256: "b".repeat(64) }).length, 1);
});

test("a section with nothing in it gives no notes: it is refused", () => {
  const r = copy({ changelog: "## [9.9.9] — 2026-01-01\n\n## [9.9.8] — 2025-01-01" }).check();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /CHANGELOG\.md's 9\.9\.9 entry has no notes/);
});

test("the notes of the release command are written to a file that holds the section", () => {
  const c = copy();
  const r = c.check();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--notes-file dist\/notes\.md/);
  assert.equal(fs.readFileSync(path.join(c.dist, "notes.md"), "utf8"), "Words.\n");
});
