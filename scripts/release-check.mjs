// `npm run release:check`: refuses a release whose version, changelog or package contents
// disagree, then prints the exact commands that cut it. It publishes nothing itself: tagging and
// creating the GitHub release are a maintainer's outward-facing step (see CONTRIBUTING.md).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const pkg = JSON.parse(read("package.json"));
const plugin = JSON.parse(read("orca-plugin.json"));
const problems = [];
const v = pkg.version;
if (plugin.version !== v) problems.push(`orca-plugin.json says ${plugin.version}, package.json says ${v}`);
const top = /^## \[(\d+\.\d+\.\d+)\] — (.+)$/m.exec(read("CHANGELOG.md"));
if (!top || top[1] !== v) problems.push(`CHANGELOG.md's first entry is ${top?.[1] ?? "missing"}, not ${v}`);
else if (!/^\d{4}-\d{2}-\d{2}$/.test(top[2].trim())) problems.push(`CHANGELOG.md's ${v} entry is dated "${top[2]}"; put the release date (YYYY-MM-DD)`);
// npm <= 10 prints an array, npm 11+ an object keyed by package name.
const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
const pack = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
const files = pack.files.map((f) => f.path);
for (const bad of files.filter((f) => /fleets\.json|\/test\/|\.jwk$|\.token$|\.bak$/.test(f))) problems.push(`the package would ship ${bad}`);
for (const need of ["cli/seatlink.mjs", "run-headless.mjs", "README.md", "CHANGELOG.md", "LICENSE"]) if (!files.includes(need)) problems.push(`the package is missing ${need}`);
const dirty = execFileSync("git", ["status", "--porcelain", "--", "."], { cwd: root, encoding: "utf8" }).trim();
if (dirty) problems.push("the working tree has uncommitted changes");
if (problems.length) {
  console.error(`Not ready to release ${v}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(`Ready to release seatlink ${v} (${files.length} files). From an up-to-date main, after npm test passes:

  git tag -a v${v} -m "seatlink ${v}"
  git push origin v${v}
  npm pack && shasum -a 256 mupot-seatlink-${v}.tgz > mupot-seatlink-${v}.tgz.sha256
  gh release create v${v} mupot-seatlink-${v}.tgz mupot-seatlink-${v}.tgz.sha256 -R Mumega-com/seatlink --title "seatlink ${v}" --notes-file <(awk '/^## \\[${v.replace(/\./g, "\\\\.")}\\]/{f=1;next} /^## \\[/{f=0} f' CHANGELOG.md)
`);
