// What the README tells a person to type has to exist, and its links have to lead
// somewhere. No network: web links are only checked for the version in them.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { COMMANDS } from "../lib/setup/cli.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const readme = read("README.md");
const version = JSON.parse(read("package.json")).version;

// Code blocks, inline code, and nothing else: prose may say "seatlink" freely.
const fences = [...readme.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
// The first cell of a table row is what a person sees ("You see"), not what they type.
const prose = readme.replace(/```[\s\S]*?```/g, "").replace(/^\| `[^`\n]*` \|/gm, "|");
const inline = [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
const commandLines = [...fences.flatMap((f) => f.split("\n")), ...inline]
  .map((line) => /^\s*(?:\$ )?(?:~\/\.local\/bin\/)?seatlink ([a-z-]+)(.*)$/.exec(line))
  .filter(Boolean);

test("every seatlink command in the README exists", () => {
  assert.ok(commandLines.length > 3);
  const service = read("lib/setup/cli.mjs") + read("lib/setup/service-install.mjs");
  for (const [line, cmd, rest] of commandLines) {
    assert.ok(Object.hasOwn(COMMANDS, cmd), `no such command: ${line.trim()}`);
    const code = rest.split("#")[0];
    if (cmd === "service") {
      const sub = /^\s+([a-z]+)/.exec(code)?.[1];
      if (sub) assert.ok(service.includes(`"${sub}"`), `no such service command: ${line.trim()}`);
    }
    for (const [flag] of code.matchAll(/--[a-z-]+/g)) {
      assert.ok(service.includes(flag), `no such flag: ${flag} in ${line.trim()}`);
    }
  }
});

const slugs = (markdown) =>
  markdown
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .filter((l) => /^#{1,6} /.test(l))
    .map((l) =>
      l.replace(/^#+ /, "").trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-"),
    );

test("every link in the README has a target", () => {
  const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length > 3);
  for (const link of links) {
    if (/^https?:/.test(link)) continue;
    const [file, anchor] = link.split("#");
    const target = file || "README.md";
    assert.ok(fs.existsSync(path.join(root, target)), `missing file: ${link}`);
    if (anchor) assert.ok(slugs(read(target)).includes(anchor), `missing heading: ${link}`);
  }
});

test("the README downloads the version it belongs to", () => {
  const named = [...readme.matchAll(/releases\/download\/v(\d+\.\d+\.\d+)\/|mupot-seatlink-(\d+\.\d+\.\d+)\.tgz/g)];
  assert.ok(named.length > 0);
  for (const m of named) assert.equal(m[1] ?? m[2], version, m[0]);
});
