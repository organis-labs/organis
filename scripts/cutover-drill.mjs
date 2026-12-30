// Offline rehearsal. Only fresh fixture databases are opened.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {cutover,resumeCutover} from '../packages/runtime/src/cutover.mjs';
import {readParity} from '../packages/runtime/src/cutover-parity.mjs';
import {offlineReader,readOfflineProjectParity} from '../packages/runtime/src/cutover-reader.mjs';

const project={realmId:'demo',logicalProjectId:'sample'};
const hash=value=>createHash('sha256').update(value).digest('hex');
const records={
  control:[{id:'run',state:'completed',sequence:4}],
  search:[{id:'hit',rank:0,contentDigest:hash('note')}],
  handoff:[{id:'task',sequence:1,contentDigest:hash('next')}],
  skills:[{id:'tool',version:'1',manifestDigest:hash('pack')}],
  approval:[]
};
const features=Object.keys(records);
const scope=feature=>({...project,feature});
const dir=mkdtempSync(join(tmpdir(),'organis-switch-'));
const connections=[];
function open(name,options={}) {
  const db=new DatabaseSync(join(dir,name),options);
  connections.push(db);
  return db;
}
function client(source) {
  const file=join(dir,source);
  const db=open(source);
  db.exec(`
    CREATE TABLE parity_checkpoint(snapshot TEXT PRIMARY KEY,source TEXT,hostId TEXT,
      realmId TEXT,logicalProjectId TEXT,feature TEXT,epoch INTEGER,revision INTEGER,
      complete INTEGER,total INTEGER,position INTEGER) STRICT;
    CREATE TABLE parity_rows(snapshot TEXT,payload TEXT) STRICT;
  `);
  // The fixture producer knows the expected positions independently of the reader.
  function publish(feature,epoch,revision,rows) {
    db.exec('BEGIN');
    db.prepare('DELETE FROM parity_rows WHERE snapshot=?').run(feature);
    for (const row of rows) db.prepare('INSERT INTO parity_rows VALUES (?,?)').run(feature,JSON.stringify(row));
    db.prepare('INSERT OR REPLACE INTO parity_checkpoint VALUES (?,?,?,?,?,?,?,?,1,?,?)')
      .run(feature,source,'local',project.realmId,project.logicalProjectId,feature,epoch,revision,rows.length,revision);
    db.exec('COMMIT');
  }
  for (const feature of features) publish(feature,1,0,records[feature]);
  return {file,publish,read:offlineReader(file,{source,hostId:'local'})};
}

async function rehearse() {
  const legacy=client('legacy'),organis=client('organis');
  const clients=[legacy,organis];
  let journal=open('journal'),witness=open('witness');
  const connect=factory=>Object.fromEntries(features.map(f=>[f,factory(journal,scope(f),witness)]));
  let authorities=connect(cutover);
  const inspect=(reader,current)=>readParity(reader,current,legacy.read,organis.read);
  const sweep=()=>readOfflineProjectParity(project,authorities,clients,inspect);
  const compare=()=>inspect(authorities.approval,scope('approval'));
  const first=await sweep();
  assert.ok(first.equal && !first.blocked && first.features.length===5);
  const initial=compare().snapshots;
  assert.equal(authorities.approval.change('organis',initial,[]).epoch,2);
  const jobs=['denied','expired','approved'].map(decision=>({
    writer:'organis',epoch:2,command:'job-'+decision,inputDigest:hash(decision),decision
  }));
  const job=jobs[2];
  assert.throws(()=>authorities.approval.begin({...job,writer:'legacy',epoch:1}),/stale/);
  for (const request of jobs.slice(0,2)) {
    const answer=authorities.approval.begin(request);
    assert.equal(answer.dispatch,false);
    assert.equal(answer.state,request.decision);
  }
  const grant=authorities.approval.begin(job);
  assert.equal(grant.dispatch,true);
  // Only the synthetic worker writes effects. No uniqueness constraint masks a replay.
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync('receipts');
    db.exec('CREATE TABLE effects(attempt TEXT, command TEXT, digest TEXT) STRICT');
    db.prepare('INSERT INTO effects VALUES (?,?,?)').run(...process.argv.slice(1));
    process.exit(73);
  `,grant.attempt,job.command,job.inputDigest],{cwd:dir,encoding:'utf8',timeout:10000});
  assert.equal(child.status,73);
  assert.equal(child.stdout,'');
  journal.close();
  witness.close();
  journal=open('journal');
  witness=open('witness');
  authorities=connect(resumeCutover);
  const api=authorities.approval;
  assert.equal(api.begin(job).dispatch,false);
  const [lost]=api.unresolved();
  assert.equal(api.unresolved().length,1);
  assert.equal(lost.command,job.command);
  const rows=jobs.map(({command:id,inputDigest,decision})=>({id,inputDigest,decision}));
  const publish=(epoch,revision)=>clients.forEach(c=>c.publish('approval',epoch,revision,rows));
  publish(2,3);
  const pending=await sweep();
  assert.ok(pending.equal && pending.blocked);
  assert.throws(()=>api.change('legacy',compare().snapshots,rows),/stale/);
  const receipts=open('receipts',{readOnly:true});
  const effects=()=>receipts.prepare('SELECT * FROM effects').all().map(row=>({...row}));
  assert.deepEqual(effects(),[{attempt:lost.attempt,command:lost.command,digest:job.inputDigest}]);
  const receipt={...job,attempt:effects()[0].attempt,outcome:'applied'};
  assert.equal(api.reconcile(receipt),true);
  assert.equal(api.reconcile(receipt),false);
  assert.throws(()=>api.change('legacy',initial),/stale/);
  publish(2,4);
  organis.publish('approval',2,4,rows.slice(1));
  const drift=await sweep();
  assert.equal(drift.equal,false);
  assert.throws(()=>api.change('legacy',compare().snapshots,rows),/stale/);
  organis.publish('approval',2,4,rows);
  const restored=await sweep();
  assert.ok(restored.equal && !restored.blocked);
  assert.equal(api.change('legacy',compare().snapshots,rows).epoch,3);
  assert.throws(()=>api.begin(job),/stale/);
  for (const request of jobs) {
    const replay=api.begin({...request,writer:'legacy',epoch:3});
    assert.equal(replay.dispatch,false);
    assert.equal(replay.state,request===job?'applied':request.decision);
  }
  publish(3,4);
  const final=await sweep();
  assert.ok(final.equal && !final.blocked && final.features.every(f=>f.writer==='legacy'));
  assert.equal(api.unresolved().length,0);
  assert.equal(effects().length,1);
  return {synthetic:true,features:final.features.length,decisions:rows.length,
    lostReplyBlocked:pending.blocked,missingRowDetected:!drift.equal,
    effects:effects().length,unresolved:api.unresolved().length,writer:api.status().writer};
}

try {
  assert.equal(process.argv.length,2,'This rehearsal takes no arguments');
  console.log(JSON.stringify(await rehearse()));
} finally {
  for (const db of connections.reverse()) if (db.isOpen) db.close();
  rmSync(dir,{recursive:true,force:true});
}
