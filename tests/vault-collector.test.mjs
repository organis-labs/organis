import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateKeyPair} from 'jose';
import {createVault} from '@organis/vault';
import {collector} from '../packages/vault/src/collector.mjs';

const [device, recovery, writer] = await Promise.all(['RSA-OAEP-256','RSA-OAEP-256','EdDSA'].map(alg=>generateKeyPair(alg)));
const vault = await createVault({realmId:'personal',logicalProjectId:'fixture',epoch:1,
  writer:writer.publicKey,devices:[device.publicKey],recovery:recovery.publicKey});
const base = {vault, signingKey:writer.privateKey, epoch:1, stream:randomUUID()};
const msg = text => ({type:'event_msg', payload:{type:'agent_message',message:text}});
const file = text => ({type:'attachment',mime:'text/plain',bytes:Buffer.from(text)});
test('durable cursor preserves gaps across restarts and only stores approved ciphertext', async t => {
  const dir = mkdtempSync(join(tmpdir(),'vault-test-'));
  const path = join(dir,'fixture.sqlite');
  let db = new DatabaseSync(path);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const source = provider => collector({...base,db,provider,approve:({seq})=>seq!==5});
  let a = source('codex');
  assert.equal(await a.ingest(3, file('attachment marker')), 'stored');
  assert.equal(await a.ingest(1, msg('allowed marker')), 'stored');
  assert.deepEqual(a.status(),{through:1,last:3,gaps:[[2,2]]});
  db.close();
  db = new DatabaseSync(path);
  a = source('codex');
  assert.equal(await a.ingest(3, file('attachment marker')), 'duplicate');
  assert.equal(await a.ingest(2, msg('token=denied marker')), 'excluded');
  assert.equal(await a.ingest(4, file('password=denied marker')), 'excluded');
  assert.equal(await a.ingest(5, msg('unapproved marker')), 'excluded');
  assert.equal(await a.ingest(6, {type:'tool_result',text:'tool marker'}), 'excluded');
  assert.deepEqual(a.status(),{through:6,last:6,gaps:[]});
  const b = source('claude');
  const event = {type:'assistant',message:{content:[{type:'text',text:'claude marker'}]}};
  assert.deepEqual((await Promise.all([b.ingest(1,event),b.ingest(1,event)])).sort(),['duplicate','stored']);
  assert.equal(await b.ingest(2,{type:'user',message:{content:[{type:'text',text:'pass'},{type:'text',text:'word=denied marker'}]}}),'excluded');
  assert.equal(b.status().through,2);
  const rows = db.prepare('SELECT * FROM vault_events WHERE envelope IS NOT NULL').all();
  assert.equal(rows.length,3);
  const texts = await Promise.all(rows.map(async row=>new TextDecoder().decode(await vault.open(row,row.envelope,device.privateKey))));
  assert.deepEqual(texts.sort(),['attachment marker', ...['allowed marker','claude marker'].map(text=>JSON.stringify({role:'assistant',text}))]);
  assert.equal(readFileSync(path).includes('marker'),false);
});
test('no approval excludes content and failed encryption leaves positions retryable', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const args = {...base,db,provider:'codex'};
  assert.equal(await collector(args).ingest(1,msg('synthetic')),'excluded');
  const bad = collector({...args,approve:()=>true,epoch:2});
  await assert.rejects(bad.ingest(2,msg('synthetic')),/Invalid vault/);
  assert.equal(bad.status().through,1);
  assert.equal(await collector({...args,approve:()=>true}).ingest(2,msg('synthetic')),'stored');
});

test('JSONL stops before a partial tail and resumes within the correct project', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const args = {...base,db,provider:'claude',approve:({logicalProjectId})=>logicalProjectId==='fixture'};
  const line = JSON.stringify({type:'user',message:{content:'demo'}});
  const r = collector(args);
  const first = await r.ingestLines([line,'{"type":']);
  assert.deepEqual(first,{stored:1,excluded:0,duplicate:0,malformed:1,resumeAt:2});
  assert.equal((await r.ingestLines([line],first.resumeAt)).stored,1);
  assert.equal((await r.ingestLines([line,line])).duplicate,2);
  const other = await createVault({realmId:'personal',logicalProjectId:'other',epoch:1,
    writer:writer.publicKey,devices:[device.publicKey],recovery:recovery.publicKey});
  const alternate = collector({...args,vault:other});
  assert.equal(alternate.status().through,0);
  assert.equal((await alternate.ingestLines([line])).excluded,1);
  assert.equal(r.status().through,2);
});
