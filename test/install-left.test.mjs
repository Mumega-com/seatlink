// What the reviewers left about the one line: a file of yours stays, what worked keeps working.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { UNIT_NAME, OWNER_MARKER, serviceProgram } from "../lib/setup/service-install.mjs";
import { VERSION, OLD, FAKE_SYSTEMCTL, server, script, computer, run, nothingLeft, readOnly, ownService, tmp } from "./fixtures/installer.mjs";

const line = async (c, opts) => {
  const s = await server();
  const r = await run(c, script(s.base), opts);
  s.close();
  return r;
};
const installed = (dir) => path.join(dir, "lib/node_modules/mupot-seatlink");
const MINE = "#!/bin/sh\n# mine\necho \"my own seatlink: $*\"\n";
const put = (file, text, mode = 0o755) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };

test("a wrapper of your own at ~/.local/bin/seatlink stays when Seatlink is updated below ~/.local", { skip: process.platform !== "linux" }, async () => {
  const c = computer();
  c.put(c.share);
  put(c.link, MINE);
  ownService(c, c.share);
  c.env.PATH = `${c.tools}:${path.dirname(c.link)}`;
  const r = await line(c);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(c.link, "utf8"), MINE);
  assert.equal(c.version(c.share), VERSION);
  assert.ok(r.out.includes(`${c.link} is not Seatlink's, so it was left as it is; the command is at ${c.share}/bin/seatlink`), r.out);
  assert.ok(r.out.includes(`in a terminal: ${c.share}/bin/seatlink connect`), r.out);
  // Removing says nothing about your file either.
  const bye = await run(c, "", { cmd: `"${c.share}/bin/seatlink" uninstall` });
  assert.ok(bye.out.includes('To remove the program: rm -rf "$HOME/.local/share/seatlink"\n'), bye.out);
});

test("another program of that name at ~/.local/bin/seatlink: installed beside it, and said", { skip: process.getuid() === 0 }, async () => {
  for (const mine of [(c) => fs.writeFileSync(c.link, MINE, { mode: 0o755 }), (c) => fs.symlinkSync("/usr/bin/true", c.link)]) {
    const c = computer();
    readOnly(c);
    fs.mkdirSync(path.dirname(c.link), { recursive: true });
    mine(c);
    const before = fs.lstatSync(c.link).isSymbolicLink() ? fs.readlinkSync(c.link) : fs.readFileSync(c.link, "utf8");
    const r = await line(c);
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.lstatSync(c.link).isSymbolicLink() ? fs.readlinkSync(c.link) : fs.readFileSync(c.link, "utf8"), before);
    assert.equal(c.version(c.share), VERSION);
    assert.match(r.out, /is not Seatlink's, so it was left as it is/);
    assert.doesNotMatch(r.out, /export PATH/);
  }
});

test("a foreign program called seatlink that answers `version` is not ours and is not told to update", async () => {
  const c = computer();
  const calls = path.join(c.d, "foreign.log");
  put(path.join(c.tools, "seatlink"), `#!/bin/sh\necho "$*" >> "${calls}"\necho "seatlink 0.0.1"\n`);
  const r = await line(c);
  assert.equal(r.code, 0, r.out);
  assert.equal(c.installs().length, 1);
  assert.doesNotMatch(fs.readFileSync(calls, "utf8"), /update|connect/);
});

for (const [what, program, said] of [
  ["a git checkout", (c) => { const d = path.join(c.d, "clone"); fs.mkdirSync(path.join(d, ".git"), { recursive: true }); return path.join(d, "run-headless.mjs"); }, /runs from a git checkout \(.*clone\), so it is left alone and nothing was installed/],
  ["something that is not an npm installation", (c) => path.join(c.d, "unpacked/run-headless.mjs"), /which is not an npm installation, so it is left alone and nothing was installed/],
]) {
  test(`your own service that runs ${what} is left alone`, { skip: process.platform !== "linux" }, async () => {
    const c = computer();
    ownService(c);
    const unit = path.join(c.home, ".config/systemd/user", UNIT_NAME);
    const text = `# ${OWNER_MARKER}\n[Service]\nExecStart="node" "${program(c)}"\n`;
    fs.writeFileSync(unit, text);
    const r = await line(c);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, said);
    assert.deepEqual(c.installs(), []);
    assert.equal(fs.readFileSync(unit, "utf8"), text);
    nothingLeft(c);
  });
}

test("the program a service file starts is read with & and % as they are", () => {
  assert.equal(serviceProgram(`<plist><array><string>node</string><string>/a/R&amp;D node/lib/run-headless.mjs</string></array></plist>`), "/a/R&D node/lib/run-headless.mjs");
  assert.equal(serviceProgram(`[Service]\nExecStart="/usr/bin/node" "/a/50%% off/run-headless.mjs"\n`), "/a/50% off/run-headless.mjs");
});

test("a hand-made unit that cannot be read stops the line with a sentence", { skip: process.platform !== "linux" || process.getuid() === 0 }, async () => {
  const c = computer();
  const unit = path.join(c.home, ".config/systemd/user/orca-seatlink.service");
  put(unit, "[Service]\n", 0o000);
  const r = await line(c);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /could not read .*orca-seatlink\.service.*so nothing was installed/);
  assert.deepEqual(c.installs(), []);
});

test("a hand-made unit whose state cannot be asked stops the line the same way", { skip: process.platform !== "linux" }, async () => {
  const c = computer();
  put(path.join(c.home, ".config/systemd/user/orca-seatlink.service"), "[Service]\nExecStart=/x/run-headless.mjs\n", 0o644);
  put(path.join(c.tools, "systemctl"), FAKE_SYSTEMCTL.replace('case "$*" in', 'case "$*" in\n  *is-*orca-seatlink*) echo "no bus" >&2; exit 1 ;;'), 0o755);
  const r = await line(c);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /could not check whether orca-seatlink\.service.*so nothing was installed/);
  assert.deepEqual(c.installs(), []);
});

test("npm that puts the command elsewhere than `npm prefix -g` says: the program is still found", async () => {
  const c = computer();
  c.env.FAKE_NPM_BIN = "none";
  const r = await line(c);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(`in a terminal: ${installed(c.prefix)}/cli/seatlink.mjs connect`), r.out);
});

test("installed but nowhere to be found: a sentence with the folder, exit 1", async () => {
  const c = computer();
  c.env.FAKE_NPM_BIN = "nowhere";
  const r = await line(c);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(`npm said it installed Seatlink, but it is not in ${c.prefix}/lib/node_modules`), r.out);
});

test("the command printed at the end can be pasted when the path has a blank", async () => {
  const c = computer();
  c.prefix = path.join(c.d, "my global");
  fs.mkdirSync(path.join(c.prefix, "lib/node_modules"), { recursive: true });
  fs.mkdirSync(path.join(c.prefix, "bin"));
  c.env.FAKE_PREFIX = c.prefix;
  const r = await line(c);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(`in a terminal: '${c.prefix}/bin/seatlink' connect`), r.out);
});

test("no HOME, no temporary folder, or only npm missing: one sentence each", async () => {
  for (const [spoil, said] of [
    [(c) => delete c.env.HOME, /^HOME is not set, so nothing was installed\.$/m],
    [(c) => { c.env.TMPDIR = path.join(c.d, "gone"); }, /The temporary folder .*gone is not there, so nothing was installed\./],
    [(c) => fs.rmSync(path.join(c.tools, "npm")), /^npm was not found\. /m],
  ]) {
    const c = computer();
    spoil(c);
    const r = await line(c);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, said);
  }
});

test("the script downloads over https only when its address is https", () => {
  assert.match(script("https://example.invalid/d"), /curl --proto "=\$\{BASE%%:\*\}" -fsSL/);
});

test("a program that answers like Seatlink but is another package is not ours", async () => {
  const c = computer();
  const other = tmp("other-pkg-");
  fs.writeFileSync(path.join(other, "package.json"), JSON.stringify({ name: "something-else" }));
  const calls = path.join(c.d, "foreign.log");
  put(path.join(c.tools, "seatlink"), `#!/bin/sh\necho "$*" >> "${calls}"\necho "seatlink 0.0.1 (package: ${other})"\n`);
  const r = await line(c);
  assert.equal(r.code, 0, r.out);
  assert.equal(c.installs().length, 1);
  assert.doesNotMatch(fs.readFileSync(calls, "utf8"), /update/);
});
