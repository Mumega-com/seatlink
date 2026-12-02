import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeOrcaMailBridge, retryFileForSeat, formatBridged } from '../lib/orcamail.mjs';

function rig(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'plugin-13-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const tokenFile=path.join(dir,'fixture');fs.writeFileSync(tokenFile,'fixture',{mode:0o600});
  const r={dir,source:[],records:new Map(),calls:[],alerts:[],failed:new Set(),cursorFile:path.join(dir,'cursor.json')};
  r.args={seat:'seat',handle:'term',agent:'agent',tokenFile,live:true};
  r.row=(id,sequence)=>({id,sequence,to_handle:'term',body:`private ${id}`});
  r.retry=retryFileForSeat(r.cursorFile,'seat');
  r.options={cursorFile:r.cursorFile,gapFile:path.join(dir,'gap.json'),api:'https://fixture.invalid',
    orca:{orchestrationInbox:async()=>r.source},
    notifyOperator:async event=>{r.alerts.push(event);return {ok:true};},
    fetchImpl:async(_url,init)=>{
      const a=JSON.parse(init.body).params.arguments;r.calls.push(a);
      if(r.failed.has(a.request_id))return new Response('fixture outage',{status:404});
      const old=r.records.get(a.request_id);
      if(old && old!==a.body)return new Response(JSON.stringify({result:{isError:true,structuredContent:{error:'request_id_conflict'}}}));
      r.records.set(a.request_id,a.body);
      return new Response(JSON.stringify({result:{structuredContent:{id:`stored-${a.request_id}`,duplicate:!!old}}}));
    },
  };
  r.pass=()=>makeOrcaMailBridge(r.options).pass(r.args);
  r.read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
  return r;
}

test('issue13 a: an old cursor resumes through named duplicate receipts without a history ACK',async t=>{
  for(const legacyCensus of [false,true]){
    const r=rig(t);r.source=[48,49,50,51].map(n=>r.row(`msg_${n}`,n));
    fs.writeFileSync(r.cursorFile,JSON.stringify({seat:50}));
    for(const m of r.source.filter(m=>m.sequence<=50))r.records.set(`orca:${m.id}`,formatBridged(m));
    if(legacyCensus)fs.writeFileSync(r.retry,JSON.stringify({version:1,seat:'seat',agent:'agent',rows:[],source_window:r.source.map(m=>({source_id:m.id,sequence:m.sequence}))}));
    const out=await r.pass();
    assert.equal(out.held,undefined,'old cursor or observed-only census is not an operator hold');
    assert.equal(out.sent,1);assert.equal(out.duplicate,3);
    assert.equal(r.read(r.cursorFile).seat,51);
    assert.equal(r.records.has('orca:msg_51'),true);
    assert.equal(r.alerts.length,0);
    const count=r.calls.length;await r.pass();
    assert.equal(r.calls.length,count,'stored receipt census avoids replay on every tick');
  }
});

test('issue13 b: a late lower row is retained on failure and delivered while the seat continues',async t=>{
  const r=rig(t);r.source=[r.row('msg_9',9)];await r.pass();
  r.source=[r.row('msg_8',8),r.row('msg_10',10)];r.failed.add('orca:msg_8');
  const out=await r.pass();
  assert.equal(out.held,undefined);assert.equal(r.records.has('orca:msg_10'),true,'later mail still delivers');
  assert.equal(r.records.has('orca:msg_8'),false);
  assert.equal(r.read(r.retry).rows.some(x=>x.source_id==='msg_8'&&!x.stored_id),true,'never prune unconfirmed rows below the cursor');
  assert.equal(r.read(r.cursorFile).seat,9,'late unconfirmed custody holds only the frontier');
  r.source=[];r.failed.clear();await r.pass();
  assert.equal(r.records.has('orca:msg_8'),true,'late row survives source-window disappearance');
  assert.equal(r.read(r.cursorFile).seat,10);assert.equal(r.alerts.length,0);
});

test('issue13 c: a failed hold alert retries on the next tick then stops after delivery',async t=>{
  const r=rig(t);r.source=[r.row('original',1)];r.failed.add('orca:original');await r.pass();
  r.args.agent='replacement';let attempts=0;
  r.options.notifyOperator=async event=>{r.alerts.push(event);return {ok:++attempts>1};};
  await r.pass();assert.equal(r.alerts.length,1);
  await r.pass();assert.equal(r.alerts.length,1,'#16: failed hold alert backs off, not next tick');
  r.options.now=()=>Date.now()+2*60*60*1000;
  await r.pass();assert.equal(r.alerts.length,2,'known failed hold notification retries after the one-hour backoff');
  assert.equal(r.alerts[0].key,r.alerts[1].key);
  await r.pass();assert.equal(r.alerts.length,2,'confirmed human warning stays once per hold');
  assert.equal(r.calls.length,1,'notification retry never retargets accepted mail');
  assert.equal(r.read(r.retry).agent,'agent');
  assert.equal(Object.values(r.read(`${r.retry}.operator.json`).events)[0].status,'delivered');
});


for(const mode of ['receipt','retained'])test(`known source ID cannot change sequence (${mode})`,async t=>{
  const r=rig(t);r.source=[r.row('same_id',9)];
  if(mode==='retained')r.failed.add('orca:same_id');
  await r.pass();const before=r.calls.length;
  r.source=[r.row('same_id',8)];const out=await r.pass();
  assert.equal(out.held,'source_sequence_collision');
  assert.equal(r.calls.length,before,'changed source identity is held before send/duplicate confirmation');
});

test('old source-history hold queues captured lower rows before archival and source loss',async t=>{
  const r=rig(t);fs.writeFileSync(r.cursorFile,JSON.stringify({seat:9}));
  const m=r.row('held_8',8),file=`${r.retry}.hold.json`;
  fs.writeFileSync(file,JSON.stringify({version:1,seat:'seat',agent:'agent',previous_agent:'agent',cursor:9,reason:'source_sequence_unproven',notice_key:'orca-mail-hold:fixture',rows:[{source_id:m.id,sequence:m.sequence,body:formatBridged(m),request_id:`orca:${m.id}`,observed_agent:'agent'}]}));
  let captured=false;const fetch=r.options.fetchImpl;
  r.options.fetchImpl=async(...args)=>{captured=fs.existsSync(r.retry)&&r.read(r.retry).rows.some(x=>x.source_id==='held_8'&&!x.stored_id);return fetch(...args);};
  const out=await r.pass();assert.equal(out.held,undefined);
  assert.equal(captured,true,'durable queue must exist before the first outbound send');
  assert.equal(r.records.has('orca:held_8'),true);
  assert.equal(fs.existsSync(file),false);
  assert.equal(fs.readdirSync(r.dir).some(name=>name.includes('.queued-')),true);
  assert.equal(r.read(r.cursorFile).seat,9);assert.equal(r.alerts.length,0);
});


for(const [name,mutate] of [
  ['cached_identity',(h,r)=>{fs.writeFileSync(r.retry,JSON.stringify({version:1,seat:'seat',agent:'agent',rows:[],source_window:[{source_id:'held_8',sequence:7,stored_id:'prior-receipt'}]}));}],
  ['cursor',h=>{h.cursor=10;}],
  ['agent',h=>{h.agent='other';}],
  ['observed_agent',h=>{h.rows[0].observed_agent='other';}],
  ['reason',h=>{h.reason='recipient_changed';}],
  ['body_conflict',h=>{h.rows.push({...h.rows[0],body:'conflicting snapshot'});}],
  ['sequence_conflict',h=>{h.rows.push({...h.rows[0],source_id:'different',request_id:'orca:different'});}],
])test(`history replay refuses inconsistent ${name} custody`,async t=>{
  const r=rig(t);fs.writeFileSync(r.cursorFile,JSON.stringify({seat:9}));
  const m=r.row('held_8',8),file=`${r.retry}.hold.json`;
  const h={version:1,seat:'seat',agent:'agent',cursor:9,reason:'source_sequence_unproven',notice_key:'orca-mail-hold:fixture',rows:[{source_id:m.id,sequence:m.sequence,body:formatBridged(m),request_id:`orca:${m.id}`,observed_agent:'agent'}]};
  mutate(h,r);const prior=fs.existsSync(r.retry)?fs.readFileSync(r.retry,'utf8'):null;
  fs.writeFileSync(file,JSON.stringify(h));const out=await r.pass();
  assert.equal(out.held,h.reason);assert.equal(r.calls.length,0);
  assert.equal(fs.existsSync(file),true);
  assert.equal(fs.existsSync(r.retry)?fs.readFileSync(r.retry,'utf8'):null,prior,'refusal must preserve original queue');
});


test('source-history replay suppresses an exact named receipt cache match',async t=>{
  const r=rig(t);fs.writeFileSync(r.cursorFile,JSON.stringify({seat:9}));
  const m=r.row('held_8',8),file=`${r.retry}.hold.json`;
  fs.writeFileSync(r.retry,JSON.stringify({version:1,seat:'seat',agent:'agent',rows:[],source_window:[{source_id:m.id,sequence:8,stored_id:'prior-receipt'}]}));
  fs.writeFileSync(file,JSON.stringify({version:1,seat:'seat',agent:'agent',cursor:9,reason:'source_sequence_unproven',notice_key:'orca-mail-hold:fixture',rows:[{source_id:m.id,sequence:8,body:formatBridged(m),request_id:`orca:${m.id}`,observed_agent:'agent'}]}));
  await r.pass();assert.equal(r.calls.length,0,'proven held rows should not be resent');
  assert.equal(fs.existsSync(file),false);assert.equal(r.read(r.retry).rows.length,0);
});


test('an uncertain hold notification stays pending without a blind retry',async t=>{
  const r=rig(t);r.source=[r.row('original',1)];r.failed.add('orca:original');await r.pass();
  r.args.agent='replacement';await r.pass();
  const file=`${r.retry}.operator.json`,ledger=r.read(file);
  Object.values(ledger.events)[0].status='attempting';fs.writeFileSync(file,JSON.stringify(ledger));
  await r.pass();assert.equal(r.alerts.length,1);
  assert.equal(Object.values(r.read(file).events)[0].status,'attempting');
});


test('observe mode preserves an existing history hold and creates no replay custody',async t=>{
  const r=rig(t);fs.writeFileSync(r.cursorFile,JSON.stringify({seat:9}));r.args.live=false;
  const m=r.row('held_8',8),file=`${r.retry}.hold.json`;
  fs.writeFileSync(file,JSON.stringify({version:1,seat:'seat',agent:'agent',cursor:9,reason:'source_sequence_unproven',notice_key:'orca-mail-hold:fixture',rows:[{source_id:m.id,sequence:8,body:formatBridged(m),request_id:`orca:${m.id}`,observed_agent:'agent'}]}));
  const before=fs.readFileSync(file,'utf8');await r.pass();
  assert.equal(fs.existsSync(file),true);assert.equal(fs.readFileSync(file,'utf8'),before);
  assert.equal(fs.existsSync(r.retry),false);assert.equal(r.calls.length,0);assert.equal(r.alerts.length,0);
});


for(const mode of ['live','held'])test(`a new ID reusing a proven cached sequence needs its own receipt (${mode})`,async t=>{
  const r=rig(t);r.source=[r.row('prior',1)];await r.pass();
  const m=r.row('new_id',1);r.source=mode==='live'?[m]:[];
  if(mode==='held')fs.writeFileSync(`${r.retry}.hold.json`,JSON.stringify({version:1,seat:'seat',agent:'agent',cursor:1,reason:'source_sequence_unproven',notice_key:'orca-mail-hold:fixture',rows:[{source_id:m.id,sequence:1,body:formatBridged(m),request_id:`orca:${m.id}`,observed_agent:'agent'}]}));
  r.failed.add('orca:new_id');const failed=await r.pass();
  assert.equal(failed.held,undefined);assert.equal(r.records.has('orca:new_id'),false);
  assert.equal(r.read(r.retry).rows.some(x=>x.source_id==='new_id'&&!x.stored_id),true);
  r.source=[];r.failed.clear();await r.pass();
  assert.equal(r.records.has('orca:new_id'),true);assert.equal(r.records.has('orca:prior'),true);
  assert.equal(r.calls.filter(a=>a.request_id==='orca:new_id').length,2,'new ID requires a new stored response; prior receipt cannot cover it');
  assert.equal(r.read(r.cursorFile).seat,1);assert.equal(r.alerts.length,0);
});
