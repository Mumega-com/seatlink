import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { writeJson } from "../lib/state.mjs";
import { retryFileForSeat, makeOrcaMailBridge } from "../lib/orcamail.mjs";
import { reconcileHistory } from "../bin/seatlink-reconcile.mjs";
process.umask(0o077); // token files must not be group/world readable (readToken refuses them)

function setup(t, rows = [{ source_id: "msg_48", sequence: 48 }, { source_id: "msg_49", sequence: 49 }, { source_id: "msg_50", sequence: 50 }, { source_id: "msg_51", sequence: 51 }]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cursorFile = path.join(dir, "cursor.json"), seat = "seat", agent = "agent", retry = retryFileForSeat(cursorFile, seat);
  writeJson(cursorFile, { [seat]: 50 });
  writeJson(`${retry}.hold.json`, { version: 1, seat, agent, reason: "source_sequence_unproven", cursor: 50, notice_key: "hold-key", rows: rows.map(r => ({ ...r, body: "quoted", request_id: `orca:${r.source_id}`, observed_agent: agent })) });
  return { dir, cursorFile, seat, agent, retry };
}

test("explicit history acknowledgement queues every held unconfirmed row and archives the hold", t => {
  const x = setup(t); const r = reconcileHistory({ seat: x.seat, agent: x.agent, expectedHoldKey: "hold-key", ackHistory: true, cursorFile: x.cursorFile });
  assert.equal(r.ok, true); assert.equal(r.imported, 4); const retry = JSON.parse(fs.readFileSync(x.retry, "utf8"));
  assert.deepEqual(retry.rows.map(row => row.sequence), [48, 49, 50, 51]);
  assert.equal(fs.existsSync(`${x.retry}.hold.json`), false);
  assert.equal(fs.readdirSync(path.dirname(x.retry)).filter(name => name.includes(".resolved-")).length, 1);
});

test("refuses wrong key, recipient, missing acknowledgement, malformed rows, and collisions without changing custody", t => {
  for (const mutate of [
    x => ({ ...x, expectedHoldKey: "wrong" }), x => ({ ...x, agent: "other" }), x => ({ ...x, ackHistory: false }),
  ]) { const x = setup(t); const r = reconcileHistory({ seat: x.seat, agent: x.agent, expectedHoldKey: "hold-key", ackHistory: true, cursorFile: x.cursorFile, ...mutate(x) }); assert.equal(r.ok, false); assert.ok(fs.existsSync(`${x.retry}.hold.json`)); }
  const x = setup(t); writeJson(x.retry, { version: 1, seat: x.seat, agent: x.agent, rows: [{ source_id: "msg_51", sequence: 60, body: "x", request_id: "orca:msg_51" }], source_window: [] });
  assert.equal(reconcileHistory({ seat: x.seat, agent: x.agent, expectedHoldKey: "hold-key", ackHistory: true, cursorFile: x.cursorFile }).ok, false);
});

test("CLI does not treat --seat as a cursor path when optional --cursor-file is absent", t => {
  const x = setup(t); const state = path.join(x.dir, "default-state"); fs.mkdirSync(state, { mode: 0o700 });
  const defaultCursor = path.join(state, "orca-mail-cursor.json");
  fs.renameSync(x.cursorFile, defaultCursor);
  const oldRetry = retryFileForSeat(x.cursorFile, x.seat), newRetry = retryFileForSeat(defaultCursor, x.seat);
  fs.renameSync(`${oldRetry}.hold.json`, `${newRetry}.hold.json`);
  const run = spawnSync(process.execPath, ["bin/seatlink-reconcile.mjs", "--seat", x.seat, "--agent", x.agent, "--expect-hold", "hold-key", "--ack-history"], { cwd: path.join(import.meta.dirname, ".."), env: { ...process.env, ORCA_SEATLINK_STATE: state }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /"ok":true/);
});

test("an identical accepted held row preserves retry receipts while conflicts refuse unchanged files", t => {
  const x = setup(t); const row = { source_id: "msg_51", sequence: 51, body: "quoted", request_id: "orca:msg_51", attempts: 2, cooldown_until: 7, stored_id: "stored", notice_stored_id: null, last_reason: "network" };
  writeJson(x.retry, { version: 1, seat: x.seat, agent: x.agent, rows: [row], source_window: [] });
  const r = reconcileHistory({ seat: x.seat, agent: x.agent, expectedHoldKey: "hold-key", ackHistory: true, cursorFile: x.cursorFile });
  assert.equal(r.ok, true); assert.equal(JSON.parse(fs.readFileSync(x.retry, "utf8")).rows.length, 4); assert.deepEqual(JSON.parse(fs.readFileSync(x.retry, "utf8")).rows.find(value => value.source_id === "msg_51"), row);
  const y = setup(t); const hold = `${y.retry}.hold.json`, before = fs.readFileSync(hold, "utf8");
  writeJson(y.retry, { version: 1, seat: y.seat, agent: y.agent, rows: [{ ...row, body: "different" }], source_window: [] });
  assert.equal(reconcileHistory({ seat: y.seat, agent: y.agent, expectedHoldKey: "hold-key", ackHistory: true, cursorFile: y.cursorFile }).ok, false);
  assert.equal(fs.readFileSync(hold, "utf8"), before);
});


test('reconciled held snapshots deliver even after the source window disappears', async t => {
  const x=setup(t), ledger=`${x.retry}.operator.json`;
  fs.writeFileSync(ledger,'preserve notification evidence');
  const r=reconcileHistory({seat:x.seat,agent:x.agent,expectedHoldKey:'hold-key',ackHistory:true,cursorFile:x.cursorFile});
  assert.equal(r.ok,true);
  const tokenFile=path.join(x.dir,'fixture');fs.writeFileSync(tokenFile,'fixture');const sent=[];
  const bridge=makeOrcaMailBridge({cursorFile:x.cursorFile,api:'https://fixture.invalid',orca:{orchestrationInbox:async()=>[]},fetchImpl:async(_url,init)=>{
    const a=JSON.parse(init.body).params.arguments;sent.push(a);return new Response(JSON.stringify({result:{structuredContent:{id:'stored51'}}}));
  }});
  await bridge.pass({seat:x.seat,agent:x.agent,handle:'term',tokenFile,live:true});
  assert.deepEqual(sent.map(a=>[a.request_id,a.body]),[['orca:msg_48','quoted'],['orca:msg_49','quoted'],['orca:msg_50','quoted'],['orca:msg_51','quoted']]);
  assert.equal(JSON.parse(fs.readFileSync(x.cursorFile,'utf8')).seat,51);
  assert.equal(JSON.parse(fs.readFileSync(r.archiveFile,'utf8')).rows.length,4);
  assert.equal(fs.readFileSync(ledger,'utf8'),'preserve notification evidence');
});

test('conflicting below-cursor IDs refuse acknowledgement without altering files', t => {
  const x=setup(t,[{source_id:'same',sequence:48},{source_id:'same',sequence:49}]);
  const hold=`${x.retry}.hold.json`,before=fs.readFileSync(hold,'utf8');
  assert.equal(reconcileHistory({seat:x.seat,agent:x.agent,expectedHoldKey:'hold-key',ackHistory:true,cursorFile:x.cursorFile}).ok,false);
  assert.equal(fs.readFileSync(hold,'utf8'),before);assert.equal(fs.existsSync(x.retry),false);
});

test('unconfirmed retry custody below the cursor is retained and replayed', t => {
  const x=setup(t);const row={source_id:'unproved',sequence:47,body:'pending',request_id:'orca:unproved',attempts:0,cooldown_until:0,stored_id:null,notice_stored_id:null,last_reason:null};
  writeJson(x.retry,{version:1,seat:x.seat,agent:x.agent,rows:[row]});
  const out=reconcileHistory({seat:x.seat,agent:x.agent,expectedHoldKey:'hold-key',ackHistory:true,cursorFile:x.cursorFile});
  assert.equal(out.ok,true);assert.deepEqual(JSON.parse(fs.readFileSync(x.retry,'utf8')).rows.map(row=>row.sequence),[47,48,49,50,51]);
});

test('CLI rejects a value-less optional cursor flag instead of silently using default state', t => {
  const x=setup(t);const state=path.join(x.dir,'state');fs.mkdirSync(state);
  const cursorFile=path.join(state,'orca-mail-cursor.json');fs.renameSync(x.cursorFile,cursorFile);
  const retry=retryFileForSeat(cursorFile,x.seat);fs.renameSync(`${x.retry}.hold.json`,`${retry}.hold.json`);
  const run=spawnSync(process.execPath,['bin/seatlink-reconcile.mjs','--seat',x.seat,'--agent',x.agent,'--expect-hold','hold-key','--ack-history','--cursor-file'],{cwd:path.join(import.meta.dirname,'..'),env:{...process.env,ORCA_SEATLINK_STATE:state},encoding:'utf8'});
  assert.equal(run.status,1);assert.equal(fs.existsSync(`${retry}.hold.json`),true);assert.equal(fs.existsSync(retry),false);
});


test('a failed custody write leaves the active hold unarchived for safe retry', t => {
  const x=setup(t), hold=`${x.retry}.hold.json`;
  const before=fs.readFileSync(hold,'utf8');
  fs.mkdirSync(`${x.retry}.${process.pid}.tmp`); // real filesystem staging-write failure
  const out=reconcileHistory({seat:x.seat,agent:x.agent,expectedHoldKey:'hold-key',ackHistory:true,cursorFile:x.cursorFile});
  assert.equal(out.ok,false);
  assert.equal(fs.existsSync(hold),true,'do not archive before durable retry custody');
  assert.equal(fs.readFileSync(hold,'utf8'),before);
});


test('conflicting below-cursor bodies cannot be conflated by history acknowledgement', t => {
  const x=setup(t,[{source_id:'same',sequence:48},{source_id:'same',sequence:48}]);
  const file=`${x.retry}.hold.json`,hold=JSON.parse(fs.readFileSync(file,'utf8'));
  hold.rows[1].body='conflicting immutable body';fs.writeFileSync(file,JSON.stringify(hold));
  const before=fs.readFileSync(file,'utf8');
  assert.equal(reconcileHistory({seat:x.seat,agent:x.agent,expectedHoldKey:'hold-key',ackHistory:true,cursorFile:x.cursorFile}).ok,false);
  assert.equal(fs.readFileSync(file,'utf8'),before);assert.equal(fs.existsSync(x.retry),false);
});
