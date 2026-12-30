import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {cutover} from '../packages/runtime/src/cutover.mjs';
import {readParity,readProjectParity} from '../packages/runtime/src/cutover-parity.mjs';

const project={realmId:'example',logicalProjectId:'one'};
const a='a'.repeat(64), b='b'.repeat(64);
const fixtures={
  control:[{state:'queued',sequence:0},{state:'running',sequence:1}],
  search:[{rank:0,contentDigest:a},{rank:1,contentDigest:b}],
  handoff:[{sequence:1,contentDigest:a},{sequence:2,contentDigest:b}],
  skills:[{version:'1.0',manifestDigest:a},{version:'2.0',manifestDigest:b}],
  approval:[{decision:'approved',inputDigest:a},{decision:'denied',inputDigest:b}]
};
function db(t) {
  const connection=new DatabaseSync(':memory:');
  t.after(()=>connection.close());
  return connection;
}

function reader(t,source) {
  const client=db(t);
  client.exec('CREATE TABLE records(feature TEXT, payload TEXT)');
  for(const [feature,rows] of Object.entries(fixtures)) {
    rows.forEach((row,i)=>client.prepare('INSERT INTO records VALUES (?,?)')
      .run(feature,JSON.stringify({id:'record-'+i,...row})));
  }
  client.exec('PRAGMA query_only=ON');
  return checkpoint=>{
    const rows=client.prepare('SELECT payload FROM records WHERE feature=? ORDER BY rowid '+
      (source==='legacy'?'ASC':'DESC')).all(checkpoint.feature).map(r=>JSON.parse(r.payload));
    return {...checkpoint,source,complete:true,count:2,rows};
  };
}

test('two independent read-only stores support scoped cutover and rollback across five features',t=>{
  const journal=db(t);
  const left=reader(t,'legacy'), right=reader(t,'organis');
  for(const feature of Object.keys(fixtures)) {
    const scope={...project,feature};
    const api=cutover(journal,scope);
    const before=api.status();
    const match=readParity(api,scope,left,right);
    assert.equal(match.equal,true);
    assert.equal(match.blocked,false);
    assert.deepEqual(api.status(),before);
    assert.ok(!JSON.stringify(match).includes('record-'));
    const receipts=feature==='approval'?left(scope).rows:undefined;
    assert.equal(api.change('organis',match.snapshots,receipts).writer,'organis');
    assert.throws(()=>api.change('legacy',match.snapshots));
    assert.equal(api.change('legacy',readParity(api,scope,left,right).snapshots,receipts).writer,'legacy');
    const drift=readParity(api,scope,left,c=>{
      const result=right(c);
      if(feature==='search') for(const row of result.rows) row.rank=1-row.rank;
      else Object.assign(result.rows[0],fixtures[feature][0]);
      return result;
    });
    assert.equal(drift.equal,false);
    assert.throws(()=>api.change('organis',drift.snapshots));
  }
});

test('missing rows, duplicate keys, bad ranks, scope drift and unexpected payloads fail closed',t=>{
  const scope={...project,feature:'search'};
  const api=cutover(db(t),scope);
  const left=reader(t,'legacy'), right=reader(t,'organis');
  for(const mutate of [
    x=>x.rows.pop(),x=>x.rows[0].id=x.rows[1].id,x=>x.rows[0].rank=0,
    x=>x.rows[0].rank=3,x=>x.rows[0].contentDigest='bad',x=>x.rows[0].note='private',
    x=>x.complete=false,x=>x.epoch++,x=>x.revision++,x=>x.realmId='other',
    x=>x.feature='skills',x=>x.logicalProjectId='two',x=>x.source='legacy'
  ]) {
    assert.throws(()=>readParity(api,scope,left,c=>{
      const result=right(c); mutate(result); return result;
    }),/incomplete parity/);
  }
  assert.throws(()=>readParity(api,scope,left,left));
  assert.equal(api.status().revision,0);
});

test('a new command invalidates comparison and unresolved work blocks equal views',t=>{
  const scope={...project,feature:'approval'};
  const api=cutover(db(t),scope);
  const left=reader(t,'legacy'), right=reader(t,'organis');
  assert.throws(()=>readParity(api,scope,left,c=>{
    api.begin({writer:'legacy',command:'first',inputDigest:a,epoch:1,decision:'approved'});
    return right(c);
  }),/stale/);
  const match=readParity(api,scope,left,right);
  assert.equal(match.equal,true);
  assert.equal(match.blocked,true);
  assert.throws(()=>api.change('organis',match.snapshots));
});

test('persisted source checkpoint cannot be relabelled by a newer read request',t=>{
  const scope={...project,feature:'approval'};
  const api=cutover(db(t),scope);
  const legacy=reader(t,'legacy');
  const old=reader(t,'organis')({...scope,revision:0,epoch:1});
  const archive=db(t);
  archive.exec('CREATE TABLE snapshots(body TEXT)');
  archive.prepare('INSERT INTO snapshots VALUES (?)').run(JSON.stringify(old));
  archive.exec('PRAGMA query_only=ON');
  const saved=()=>JSON.parse(archive.prepare('SELECT body FROM snapshots').get().body);
  const first=readParity(api,scope,legacy,saved);
  assert.equal(first.equal,true);
  const request={writer:'legacy',command:'rejected',inputDigest:a,epoch:1,decision:'denied'};
  assert.equal(api.begin(request).dispatch,false);
  assert.throws(()=>readParity(api,scope,legacy,saved),/incomplete parity/);
  assert.throws(()=>api.change('organis',first.snapshots),/stale/);
  assert.equal(api.status().writer,'legacy');
});

function projectFixture(t) {
  const journal=db(t);
  const authorities=Object.fromEntries(Object.keys(fixtures).map(feature=>
    [feature,cutover(journal,{...project,feature})]));
  const left=reader(t,'legacy'),right=reader(t,'organis');
  const inspect=async (api,scope)=>{
    assert.deepEqual(Object.keys(api),['status','compare']);
    return readParity(api,scope,left,right);
  };
  return {authorities,left,right,inspect};
}

test('project comparison reports mixed writers, drift and uncertain outcomes without returning records',async t=>{
  const {authorities,left,right,inspect}=projectFixture(t);
  const match=await readProjectParity(project,authorities,inspect);
  assert.equal(match.equal,true);
  assert.equal(match.blocked,false);
  assert.deepEqual(match.features.map(row=>row.feature),Object.keys(fixtures));
  const skills=authorities.skills;
  skills.change('organis',readParity(skills,{...project,feature:'skills'},left,right).snapshots);
  authorities.approval.begin({writer:'legacy',command:'pending',inputDigest:a,epoch:1,decision:'approved'});
  const status=()=>Object.values(authorities).map(api=>api.status());
  const before=status();
  const report=await readProjectParity(project,authorities,(api,scope)=>readParity(api,scope,left,c=>{
    const result=right(c);
    if (scope.feature==='handoff') { result.rows.pop(); result.count--; }
    return result;
  }));
  assert.deepEqual(status(),before);
  assert.equal(report.equal,false);
  assert.equal(report.blocked,true);
  assert.deepEqual(report.features.filter(r=>r.blocked).map(r=>r.feature),['approval']);
  assert.deepEqual(report.features.filter(r=>!r.equal).map(r=>[r.feature,r.legacyCount,r.organisCount]),
    [['handoff',2,1]]);
  assert.deepEqual(report.features.filter(r=>r.writer==='organis').map(r=>r.feature),['skills']);
  assert.doesNotMatch(JSON.stringify(report),/record-|pending|digest|snapshot|example/i);
});

test('project comparison rejects missing, cross-project and moving checkpoints',async t=>{
  const {authorities,inspect}=projectFixture(t);
  const {skills,...partial}=authorities;
  await assert.rejects(readProjectParity(project,partial,inspect),/incomplete/);
  await assert.rejects(readProjectParity({...project,logicalProjectId:'other'},authorities,inspect));
  await assert.rejects(readProjectParity(project,authorities,async (api,scope)=>{
    const result=await inspect(api,scope);
    if (scope.feature==='approval') authorities.control.begin({
      writer:'legacy',command:'during',inputDigest:a,epoch:1,decision:'denied'});
    return result;
  }),/stale/);
  await assert.rejects(readProjectParity(project,authorities,async (api,scope)=>{
    if (scope.feature==='control') skills.begin({
      writer:'legacy',command:'before',inputDigest:a,epoch:1,decision:'denied'});
    return inspect(api,scope);
  }),/incomplete/);
});
