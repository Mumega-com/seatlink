// `npm run release:check`: refuses a release whose version, changelog or package contents
// disagree, or whose version is released already (a git tag). Then it makes the three files of a
// release in dist/ (package, .sha256, install.sh), checks them, and prints the commands that cut it.
// It publishes nothing itself: tagging and creating the GitHub release are a maintainer's
// outward-facing step (see CONTRIBUTING.md).
//
// --unreleased  check everything but the tag and the changelog, and print no command to publish
// --out <dir>   where the files go (default dist/)
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { tarballVersion } from "../lib/setup/update.mjs";
import { checkInstall, renderInstall } from "./install-script.mjs";

const root = path.join(import.meta.dirname, "..");
const { values: opts } = parseArgs({ options: { unreleased: { type: "boolean" }, out: { type: "string", default: "dist" } } });
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const pkg = JSON.parse(read("package.json"));
const plugin = JSON.parse(read("orca-plugin.json"));
const problems = [];
const v = pkg.version;
let notes = "";
if (plugin.version !== v) problems.push(`orca-plugin.json says ${plugin.version}, package.json says ${v}`);
if (!opts.unreleased) {
  if (execFileSync("git", ["tag", "-l", `v${v}`], { cwd: root, encoding: "utf8" }).trim()) problems.push(`${v} is released already (git tag v${v}); set the next version`);
  const changelog = read("CHANGELOG.md");
  const top = /^## \[(\d+\.\d+\.\d+)\] — (.+)$/m.exec(changelog);
  if (!changelog.split("\n").some((l) => l.startsWith(`## [${v}]`))) problems.push(`CHANGELOG.md has no section for ${v}`);
  else if (top?.[1] !== v) problems.push(`CHANGELOG.md's first entry is ${top?.[1] ?? "missing"}, not ${v}`);
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(top[2].trim())) problems.push(`CHANGELOG.md's ${v} entry is dated "${top[2]}"; put the release date (YYYY-MM-DD)`);
  // What the GitHub release will say: the lines of this version's section.
  const lines = changelog.split("\n");
  const from = lines.findIndex((l) => l.startsWith(`## [${v}]`));
  const to = lines.findIndex((l, i) => i > from && l.startsWith("## ["));
  notes = from < 0 ? "" : lines.slice(from + 1, to < 0 ? undefined : to).join("\n").trim();
  if (from >= 0 && !notes) problems.push(`CHANGELOG.md's ${v} entry has no notes`);
}
// npm <= 10 prints an array, npm 11+ an object keyed by package name.
const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
const pack = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
const files = pack.files.map((f) => f.path);
for (const bad of files.filter((f) => /fleets\.json|\/test\/|\.jwk$|\.token$|\.bak$/.test(f))) problems.push(`the package would ship ${bad}`);
for (const need of ["cli/seatlink.mjs", "run-headless.mjs", "README.md", "CHANGELOG.md", "LICENSE"]) if (!files.includes(need)) problems.push(`the package is missing ${need}`);
const dirty = execFileSync("git", ["status", "--porcelain", "--", "."], { cwd: root, encoding: "utf8" }).trim();
if (dirty) problems.push("the working tree has uncommitted changes");
const giveUp = () => {
  console.error(`Not ready to release ${v}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
};
if (problems.length) giveUp();

const out = path.resolve(root, opts.out);
fs.mkdirSync(out, { recursive: true });
execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", out], { cwd: root, stdio: "ignore" });
const name = `mupot-seatlink-${v}.tgz`;
const tgz = path.join(out, name);
const sha256 = crypto.createHash("sha256").update(fs.readFileSync(tgz)).digest("hex");
const install = path.join(out, "install.sh");
fs.writeFileSync(`${tgz}.sha256`, `${sha256}  ${name}\n`);
fs.writeFileSync(install, renderInstall({ version: v, sha256 }), { mode: 0o755 });
problems.push(...checkInstall(fs.readFileSync(install, "utf8"), { version: v, sha256 }));
const inside = await tarballVersion(tgz);
if (inside !== v) problems.push(`${name} holds version ${inside ?? "(unreadable)"}`);
execFileSync("sh", ["-n", install]);
if (problems.length) giveUp();

const notesFile = path.join(out, "notes.md");
if (!opts.unreleased) fs.writeFileSync(notesFile, `${notes}\n`);
const at = (f) => path.relative(root, f);
if (opts.unreleased) {
  console.log(`Not a release: the other checks pass for ${v} (${files.length} files). Made ${at(tgz)}, ${at(tgz)}.sha256 and ${at(install)} to look at.`);
} else {
  console.log(`Ready to release seatlink ${v} (${files.length} files). From an up-to-date main, after npm test passes:

  git tag -a v${v} -m "seatlink ${v}"
  git push origin v${v}
  gh release create v${v} ${at(tgz)} ${at(tgz)}.sha256 ${at(install)} -R Mumega-com/seatlink --title "seatlink ${v}" --notes-file ${at(notesFile)}
`);
}
