// The one line that installs Seatlink, on a new computer: the script as a release renders it, fed to
// sh the way `curl | sh` does.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { renderInstall } from "../scripts/install-script.mjs";
import { VERSION, tmp, which, GOOD, OLD, server, script, computer, run, nothingLeft } from "./fixtures/installer.mjs";

for (const shell of ["sh", "dash", "bash"]) {
  test(`${shell}: a new computer gets the package; without a terminal it is told the one command`, { skip: !which(shell) }, async () => {
    const c = computer();
    const s = await server();
    const r = await run(c, script(s.base), { shell });
    s.close();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out.split("\n")[0], new RegExp(`installs Seatlink ${VERSION.replace(/\./g, "\\.")} .*no sudo.*https://github\\.com/Mumega-com/seatlink`));
    assert.equal(c.version(c.prefix), VERSION);
    assert.equal(c.installs().length, 1);
    assert.match(c.installs()[0], /^npm install -g --ignore-scripts /);
    assert.ok(r.out.includes(`To finish, run this in a terminal: ${c.prefix}/bin/seatlink connect`), r.out);
    assert.deepEqual(c.started(), []);
    nothingLeft(c);
  });
}

test("with a terminal, connect starts with the terminal as its input", { skip: process.platform !== "linux" || !which("script") }, async () => {
  const c = computer();
  const s = await server();
  const file = path.join(c.d, "install.sh");
  fs.writeFileSync(file, script(s.base));
  const r = await run(c, "", { cmd: `script -qec 'cat ${file} | sh' /dev/null` });
  s.close();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(c.started(), [{ tty: true }]);
  nothingLeft(c);
});

test("a package that does not match the sum in the script is not installed", async () => {
  const c = computer();
  const s = await server(OLD);
  const r = await run(c, script(s.base));
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.out, /does not match its checksum, so nothing was installed/);
  assert.deepEqual(c.installs(), []);
  assert.ok(!fs.existsSync(c.share));
  nothingLeft(c);
});

test("a download that fails installs nothing", async () => {
  const c = computer();
  const s = await server();
  const r = await run(c, script(`${s.base}/elsewhere`));
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.out, /could not download/);
  assert.deepEqual(c.installs(), []);
  nothingLeft(c);
});

test("no Node, and an old Node: one sentence on how to get it, nothing downloaded", async () => {
  // A real Node that says it is 18, so only the script's own comparison can stop it.
  const old = computer({ node: null });
  const preload = path.join(old.d, "as-18.cjs");
  fs.writeFileSync(preload, 'Object.defineProperty(process, "versions", { value: { ...process.versions, node: "18.20.0" } });');
  fs.writeFileSync(path.join(old.tools, "node"), `#!/bin/sh\nexec '${process.execPath}' --require '${preload}' "$@"\n`, { mode: 0o755 });
  for (const [c, words] of [[computer({ node: null }), /Node and npm were not found/], [old, /older than 22/]]) {
    const s = await server();
    const r = await run(c, script(s.base));
    s.close();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, words);
    assert.match(r.out, /nodejs\.org/);
    assert.deepEqual(s.asked, []);
    assert.deepEqual(c.installs(), []);
  }
});

test("broken off during the download: the temporary folder is removed and nothing is installed", async () => {
  const c = computer();
  const s = await server(GOOD, { hang: true });
  const r = await run(c, script(s.base), { onStart: (p) => {
    const t = setInterval(() => { if (s.asked.length) { clearInterval(t); setTimeout(() => process.kill(-p.pid, "SIGINT"), 200); } }, 20);
  } });
  s.close();
  assert.notEqual(r.code, 0);
  assert.deepEqual(c.installs(), []);
  nothingLeft(c);
});

test("a script that arrives cut off runs nothing", async () => {
  const c = computer();
  const s = await server();
  const full = script(s.base);
  const last = full.trimEnd().lastIndexOf("\n");
  for (const cut of [Math.floor(full.length * 0.3), Math.floor(full.length * 0.7), last, last + 3]) {
    for (const shell of ["sh", "dash", "bash"].filter(which)) {
      const r = await run(c, full.slice(0, cut), { shell });
      assert.doesNotMatch(r.out, /This installs/, `${shell} ${cut}`);
    }
  }
  s.close();
  assert.deepEqual(s.asked, []);
  assert.deepEqual(c.installs(), []);
});

test("the script asks for no sudo, installs no Node and downloads one fixed version", () => {
  const text = renderInstall({ version: "1.2.3", sha256: "a".repeat(64) });
  const code = text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(code.replace(/\(no sudo\)/, ""), /sudo/);
  assert.match(code, /BASE='https:\/\/github\.com\/Mumega-com\/seatlink\/releases\/download'/);
  assert.match(code, /VERSION='1\.2\.3'/);
  assert.doesNotMatch(code, /latest|@[A-Z0-9]+@/);
  assert.throws(() => renderInstall({ version: "1.2.3'; x", sha256: "a".repeat(64) }));
  assert.throws(() => renderInstall({ version: "1.2.3", sha256: "no" }));
});

test("shellcheck has nothing to say", { skip: !which("shellcheck") }, () => {
  const f = path.join(tmp(), "install.sh");
  fs.writeFileSync(f, renderInstall({ version: "1.2.3", sha256: "a".repeat(64) }));
  execFileSync("shellcheck", [f], { stdio: "pipe" });
});

test("a system that is neither macOS nor Linux, and one without curl, get one sentence and nothing is installed", async () => {
  const other = computer();
  fs.rmSync(path.join(other.tools, "uname"));
  fs.writeFileSync(path.join(other.tools, "uname"), "#!/bin/sh\necho Other\n", { mode: 0o755 });
  const bare = computer();
  fs.rmSync(path.join(bare.tools, "curl"));
  for (const [c, words] of [[other, /macOS and Linux only/], [bare, /curl was not found/]]) {
    const s = await server();
    const r = await run(c, script(s.base));
    s.close();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, words);
    assert.deepEqual(s.asked, []);
    assert.deepEqual(c.installs(), []);
  }
});

test("on macOS the words about Node name macOS", async () => {
  const c = computer({ node: null });
  fs.rmSync(path.join(c.tools, "uname"));
  fs.writeFileSync(path.join(c.tools, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
  const r = await run(c, script("http://127.0.0.1:1/download"));
  assert.match(r.out, /On macOS, get Node 22/);
});

test("without sha256sum the sum is checked with shasum", { skip: !which("shasum") }, async () => {
  for (const [bytes, code] of [[GOOD, 0], [OLD, 1]]) {
    const c = computer();
    fs.rmSync(path.join(c.tools, "sha256sum"), { force: true });
    const s = await server(bytes);
    const r = await run(c, script(s.base));
    s.close();
    assert.equal(r.code, code, r.out);
    assert.equal(c.installs().length, code ? 0 : 1);
  }
});
