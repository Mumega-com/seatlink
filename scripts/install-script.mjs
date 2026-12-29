// install.sh, made from scripts/install.template.sh with one version and the SHA-256 of its package.
import fs from "node:fs";
import path from "node:path";

export const RELEASE_BASE = "https://github.com/Mumega-com/seatlink/releases/download";

// Each value goes between single quotes in the script, so only these shapes are accepted.
export function renderInstall({ version, sha256, base = RELEASE_BASE }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a version: ${version}`);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`not a sha256: ${sha256}`);
  if (!/^https?:\/\/[A-Za-z0-9./:_-]+$/.test(base)) throw new Error(`not a download address: ${base}`);
  return fs.readFileSync(path.join(import.meta.dirname, "install.template.sh"), "utf8")
    .replace("@VERSION@", version)
    .replace("@SHA256@", sha256)
    .replace("@BASE@", base);
}

// What is wrong with a rendered script; empty when it carries this version and this sum.
export function checkInstall(text, { version, sha256 }) {
  const has = (name, value) => text.split("\n").includes(`  ${name}='${value}'`);
  return [
    ...(has("VERSION", version) ? [] : [`install.sh does not install ${version}`]),
    ...(has("SHA256", sha256) ? [] : ["install.sh does not carry the sha256 of the package"]),
  ];
}
