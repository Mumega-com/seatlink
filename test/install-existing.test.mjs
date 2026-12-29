// The same line on a computer that has a Seatlink, a service or a file of its own already.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { UNIT_NAME } from "../lib/setup/service-install.mjs";
import { VERSION, pack, OLD, server, script, computer, run, nothingLeft, readOnly, ownService } from "./fixtures/installer.mjs";

test("a global folder that cannot be written to: installed below ~/.local, with a link and the PATH line", { skip: process.getuid() === 0 }, async () => {
  const c = computer();
  readOnly(c);
  const s = await server();
  const r = await run(c, script(s.base));
  assert.equal(r.code, 0, r.out);
  assert.equal(c.version(c.share), VERSION);
  assert.equal(fs.realpathSync(c.link), fs.realpathSync(path.join(c.share, "lib/node_modules/mupot-seatlink/cli/seatlink.mjs")));
  assert.equal(r.out.split("\n").filter((l) => l.includes('export PATH="$HOME/.local/bin:$PATH"')).length, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(c.share)), ["seatlink"], "no half folder beside it");
  nothingLeft(c);
  // With ~/.local/bin in PATH there is no such line, and the second run installs nothing.
  c.env.PATH = `${c.tools}:${path.dirname(c.link)}`;
  const again = await run(c, script(s.base));
  s.close();
  assert.equal(again.code, 0, again.out);
  assert.doesNotMatch(again.out, /export PATH/);
  assert.match(again.out, /is installed already/);
  assert.match(again.out, /in a terminal: seatlink connect/);
  assert.equal(c.installs().length, 1);
  // npm does not know about this folder: what `uninstall` says to remove must be what is there.
  const bye = await run(c, "", { cmd: `"${c.link}" uninstall` });
  assert.match(bye.out, /To remove the program: rm -rf "\$HOME\/\.local\/share\/seatlink" "\$HOME\/\.local\/bin\/seatlink"/);
});

test("run twice with a writable global folder: one installation", async () => {
  const c = computer();
  c.env.PATH = `${c.tools}:${c.prefix}/bin`;
  const s = await server();
  assert.equal((await run(c, script(s.base))).code, 0);
  const r = await run(c, script(s.base));
  s.close();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /is installed already/);
  assert.equal(c.installs().length, 1);
  nothingLeft(c);
});

for (const [where, dir] of [["npm's global folder", (c) => c.prefix], ["~/.local/share/seatlink", (c) => c.share]]) {
  test(`an older installation in ${where} is updated by seatlink update, and its service restarted`, { skip: process.platform !== "linux" }, async () => {
    const c = computer();
    c.put(dir(c));
    ownService(c);
    c.env.PATH = `${c.tools}:${dir(c)}/bin`;
    const s = await server();
    const r = await run(c, script(s.base));
    s.close();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Installed seatlink/);
    assert.match(r.out, /Background service reinstalled/);
    assert.equal(c.version(dir(c)), VERSION);
    assert.match(c.said(), /systemctl --user restart mupot-seatlink\.service/);
    if (dir(c) === c.share) {
      assert.match(c.installs()[0], /--prefix/);
      assert.ok(!fs.existsSync(path.join(c.prefix, "lib/node_modules/mupot-seatlink")), "no second copy");
      assert.ok(fs.existsSync(c.link));
    }
    nothingLeft(c);
  });
}

test("an installation only Seatlink's own service knows of is updated, not made a second time", { skip: process.platform !== "linux" }, async () => {
  const c = computer();
  const other = path.join(c.d, "other node"); // as under another Node version: not in PATH, not npm's folder of today
  c.put(other);
  ownService(c);
  const unit = path.join(c.home, ".config/systemd/user", UNIT_NAME);
  fs.writeFileSync(unit, fs.readFileSync(unit, "utf8").replace("ExecStart=node run-headless.mjs", `ExecStart="node" "${path.join(other, "lib/node_modules/mupot-seatlink/run-headless.mjs")}"`));
  const s = await server();
  const r = await run(c, script(s.base));
  s.close();
  assert.equal(r.code, 0, r.out);
  assert.equal(c.version(other), VERSION, r.out);
  assert.ok(!fs.existsSync(path.join(c.prefix, "lib/node_modules/mupot-seatlink")), "no second copy in npm's folder");
  assert.ok(!fs.existsSync(c.share), "nor below ~/.local");
  assert.ok(r.out.includes(`in a terminal: ${other}/bin/seatlink connect`), r.out);
  nothingLeft(c);
});

test("an installation your user cannot change is left alone", { skip: process.getuid() === 0 }, async () => {
  const c = computer();
  c.put(c.prefix);
  readOnly(c);
  c.env.PATH = `${c.tools}:${c.prefix}/bin`;
  const s = await server();
  const r = await run(c, script(s.base));
  s.close();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /cannot be changed by your user, so it is left alone/);
  assert.equal(c.version(c.prefix), "0.0.1");
  assert.ok(!fs.existsSync(c.share));
});

test("a git checkout is left alone", async () => {
  const c = computer();
  const clone = path.join(c.d, "clone");
  execFileSync("tar", ["-xzf", "-", "-C", c.d], { input: OLD });
  fs.renameSync(path.join(c.d, "package"), clone);
  fs.symlinkSync(path.join(clone, "cli/seatlink.mjs"), path.join(c.tools, "seatlink"));
  const s = await server();
  const r = await run(c, script(s.base));
  s.close();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /git checkout .* left alone/);
  assert.deepEqual(c.installs(), []);
});

test("a service set up by hand is left alone: under another name, and at seatlink's own name", { skip: process.platform !== "linux" }, async () => {
  for (const name of ["orca-seatlink.service", UNIT_NAME]) {
    const c = computer();
    const unit = path.join(c.home, ".config/systemd/user", name);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, "[Service]\nExecStart=node run-headless.mjs\n");
    const s = await server();
    const r = await run(c, script(s.base));
    s.close();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /set up on this computer by hand .* left alone and nothing was installed/);
    assert.deepEqual(c.installs(), []);
    assert.equal(fs.readFileSync(unit, "utf8"), "[Service]\nExecStart=node run-headless.mjs\n");
    nothingLeft(c);
  }
});

test("a folder or a file of yours where Seatlink would go is not overwritten", { skip: process.getuid() === 0 }, async () => {
  for (const mine of [(c) => path.join(c.share, "notes.txt"), (c) => c.link]) {
    const c = computer();
    readOnly(c);
    fs.mkdirSync(path.dirname(mine(c)), { recursive: true });
    fs.writeFileSync(mine(c), "mine");
    const s = await server();
    const r = await run(c, script(s.base));
    s.close();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is not Seatlink's, so nothing was installed/);
    assert.equal(fs.readFileSync(mine(c), "utf8"), "mine");
    assert.deepEqual(c.installs(), []);
  }
});

test("an installation below ~/.local that fails half way leaves nothing", { skip: process.getuid() === 0 }, async () => {
  const c = computer();
  readOnly(c);
  c.env.FAKE_NPM_FAILS = "1";
  const s = await server();
  const r = await run(c, script(s.base));
  s.close();
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(fs.readdirSync(path.dirname(c.share)), []);
  assert.ok(!fs.existsSync(c.link));
  nothingLeft(c);
});

test("when other services cannot be looked for, that is not read as a hand-made one", { skip: process.platform !== "linux" }, async () => {
  const c = computer();
  fs.writeFileSync(path.join(c.tools, "pgrep"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  const s = await server();
  const r = await run(c, script(s.base));
  s.close();
  assert.equal(r.code, 0, r.out);
  assert.equal(c.installs().length, 1);
});

test("a newer installation is not replaced by the version of the script", async () => {
  const c = computer();
  c.put(c.prefix, pack("99.0.0"));
  c.env.PATH = `${c.tools}:${c.prefix}/bin`;
  const s = await server();
  const r = await run(c, script(s.base));
  s.close();
  assert.equal(r.code, 0, r.out);
  assert.equal(c.version(c.prefix), "99.0.0");
  assert.deepEqual(c.installs(), []);
});
