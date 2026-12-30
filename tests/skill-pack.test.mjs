import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { skillPackStore, skillTemplates } from '../packages/runtime/src/skill-pack.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'organis-pack-'));
  // Windows requires every reopened profile and journal to close before removal.
  const connections = [];
  const open = filename => {
    const connection = new DatabaseSync(filename);
    connections.push(connection);
    return connection;
  };
  t.after(() => {
    for (const connection of connections) if (connection.isOpen) connection.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = open(join(dir, 'local.sqlite'));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const target = { deviceId: randomUUID(), os: 'linux', tool: 'codex', toolApi: 2, publicKey };
  const store = skillPackStore(db, target);
  const items = Object.entries(skillTemplates).map(([id, content]) => ({
    id, content, sha256: createHash('sha256').update(content).digest('hex')
  }));
  function bundle(overrides = {}) {
    const manifest = { schema: 'organis-pack-v1', id: 'review-basics', source: 'organis-fixtures',
      license: 'CC0-1.0', redistributable: true, version: 1, os: ['linux', 'darwin'], tool: 'codex',
      minToolApi: 2, permissions: ['workspace.read'], items, ...overrides };
    const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
    return Buffer.from(JSON.stringify({ manifest, signature }));
  }
  const install = bytes => store.install(store.review(bytes), { approve: () => true, reread: () => bytes });
  return { dir, db, bundle, store, target, items, install, open };
}

test('review and listing are inert, approval is explicit, single-use and device-bound', t => {
  const { db, store, target, bundle, items } = fixture(t);
  const bytes = bundle();
  const ticket = store.review(bytes);
  const other = skillPackStore(db, { ...target, deviceId: randomUUID() });
  const ids = items.map(item => item.id);
  assert.deepEqual(store.report(ticket).missing, ids);
  assert.equal(store.report(ticket).installedVersion, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pack_slots').get().n, 0);
  assert.throws(() => ticket.manifest.permissions.push('tests.read'), TypeError);
  const action = { approve: () => true, reread: () => bytes };
  assert.throws(() => other.install(ticket, action), /Review/);
  assert.throws(() => other.report(ticket), /Wrong device/);
  assert.throws(() => store.report({ ...ticket }), /Wrong device/);
  assert.throws(() => store.install({ ...ticket }, action), /Review/);
  assert.throws(() => store.install(ticket, { ...action, approve: () => 'yes' }), /approval/);
  assert.throws(() => store.install(ticket, action), /Review/);
  assert.deepEqual(store.install(store.review(bytes), action).applied, ids);
  assert.deepEqual(other.report(other.review(bytes)).missing, ids);
  db.prepare('DELETE FROM pack_items WHERE id=?').run(ids[0]);
  const report = skillPackStore(db, target);
  assert.deepEqual(report.report(report.review(bytes)).missing, [ids[0]]);
});

test('reject untrusted signers, altered bytes and signed but unreviewed metadata', t => {
  const { store, bundle, items, db, target } = fixture(t);
  const wrong = skillPackStore(db, { ...target, publicKey: generateKeyPairSync('ed25519').publicKey });
  assert.throws(() => wrong.review(bundle()), /signature/);
  const changed = JSON.parse(bundle());
  changed.manifest.version++;
  assert.throws(() => store.review(Buffer.from(JSON.stringify(changed))), /signature/);
  for (const patch of [
    { source: 'unknown' }, { license: 'unknown' }, { redistributable: false },
    { permissions: ['admin'] }, { version: 0 }, { items: [] }, { items: [items[0], items[0]] },
    { items: [{ ...items[0], sha256: '0'.repeat(64) }] }, { items: [{ ...items[0], id: '../private' }] },
    { items: [{ ...items[0], content: 'private instruction',
      sha256: createHash('sha256').update('private instruction').digest('hex') }] },
    { account: 'synthetic' }, { history: [] }, { home: '/example' }, { instructions: 'synthetic' }
  ]) assert.throws(() => store.review(bundle(patch)));
  for (const patch of [{ os: ['win32'] }, { tool: 'claude' }, { minToolApi: 3 }]) {
    assert.throws(() => store.review(bundle(patch)), /Incompatible/);
  }
  assert.throws(() => store.review(Buffer.alloc(65537)));
  assert.equal(db.prepare('SELECT count(*) AS n FROM pack_items').get().n, 0);
});

test('signed file replacement after approval, stale versions and competing installs fail closed', t => {
  const { dir, store, bundle, install } = fixture(t);
  const path = join(dir, 'pack.json');
  const original = bundle();
  const replacement = bundle({ version: 2 });
  writeFileSync(path, original);
  const ticket = store.review(readFileSync(path));
  assert.throws(() => store.install(ticket, {
    approve: () => { writeFileSync(path, replacement); return true; }, reread: () => readFileSync(path)
  }), /changed after review/);
  assert.equal(store.report(ticket).installedVersion, null);
  const competing = store.review(replacement);
  install(original);
  assert.throws(() => store.install(competing, { approve: () => true, reread: () => replacement }), /Installation changed/);
  install(replacement);
  assert.throws(() => install(original), /Stale/);
  assert.throws(() => install(replacement), /Stale/);
  assert.equal(store.report(competing).installedVersion, 2);
});

test('a failed update restores the entire projection and leaves private overrides untouched', t => {
  const { db, dir, store, bundle, install, items } = fixture(t);
  const privateFile = join(dir, 'overrides.json');
  writeFileSync(privateFile, 'synthetic override');
  const first = bundle({ items: items.slice(0, 1) });
  const initial = install(first);
  const second = bundle({ version: 2, permissions: ['workspace.read', 'tests.read'] });
  const ticket = store.review(second);
  assert.deepEqual(ticket.addedPermissions, ['tests.read']);
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON pack_items WHEN NEW.id='check-tests'
    BEGIN SELECT RAISE(ABORT, 'installation failed'); END`);
  assert.throws(() => store.install(ticket, { approve: () => true, reread: () => second }), /installation failed/);
  assert.deepEqual(store.report(store.review(first)), initial);
  db.exec('DROP TRIGGER fail_second');
  assert.equal(install(second).installedVersion, 2);
  assert.equal(readFileSync(privateFile, 'utf8'), 'synthetic override');
});

test('inventory checks the installed signature and projection without the original file or ticket', t => {
  const { db, store, target, bundle, items, install } = fixture(t);
  assert.equal(store.inventory().installedVersion, null);
  install(bundle());
  const [a, b, c] = items;
  db.prepare('DELETE FROM pack_items WHERE id=?').run(a.id);
  db.prepare('UPDATE pack_items SET content=? WHERE id=?').run('synthetic override', b.id);
  db.prepare('INSERT INTO pack_items VALUES(?,?,?,?,?)')
    .run(target.deviceId, target.tool, 'review-basics', 'synthetic local name', 'synthetic override');
  const report = skillPackStore(db, target).inventory();
  assert.deepEqual(report, { id: 'review-basics', tool: 'codex', installedVersion: 1,
    compatible: true, applied: [c.id], missing: [a.id], changed: [b.id], unexpectedCount: 1 });
  assert.equal(skillPackStore(db, { ...target, toolApi: 1 }).inventory().compatible, false);
  assert.equal(skillPackStore(db, { ...target, os: 'win32' }).inventory().compatible, false);
  assert.equal(skillPackStore(db, { ...target, deviceId: randomUUID() }).inventory().installedVersion, null);
  assert.equal(skillPackStore(db, { ...target, tool: 'claude' }).inventory().installedVersion, null);
  assert.deepEqual(store.inventory(), report);
});

test('inventory rejects misplaced or corrupted bundles and releases the read transaction', t => {
  const { db, store, bundle, install } = fixture(t);
  const bytes = bundle();
  install(bytes);
  const change = db.prepare('UPDATE pack_slots SET bundle=?');
  change.run(bundle({ tool: 'claude' }));
  assert.throws(() => store.inventory(), /Misplaced/);
  change.run(Buffer.from('invalid'));
  assert.throws(() => store.inventory(), /Invalid/);
  assert.equal(db.isTransaction, false);
  change.run(bytes);
  assert.equal(store.inventory().installedVersion, 1);
});

test('pack CLI pins a signer and requires interactive review without changing provider files',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {packCommand}=await import('../apps/cli/src/pack.mjs');
  const {dir,bundle,target}=fixture(t);
  const root=join(dir,'profile'), file=join(dir,'selection.json');
  const key=target.publicKey.export({format:'der',type:'spki'}).toString('base64');
  const invoke=(...args)=>spawnSync(process.execPath,['apps/cli/src/main.mjs','pack',...args],
    {encoding:'utf8',input:'APPLY\n'});
  const json=(...args)=>{
    const result=invoke(...args);
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  const identity=json('init',root,key);
  assert.equal(invoke('init',root,key).status,2);
  const bytes=bundle({os:[process.platform]});
  writeFileSync(file,bytes);
  const common=[root,'codex','2'];
  const inventory=()=>json('inventory',...common);
  const apply=['apply',...common,file];
  const before=readFileSync(join(root,'packs.sqlite'));
  const report=json('review',...common,file);
  assert.equal(report.fingerprint,identity.fingerprint);
  assert.equal(report.target.deviceId,identity.deviceId);
  assert.equal(report.current.installedVersion,null);
  assert.equal(report.digest,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(inventory().installedVersion,null);
  assert.deepEqual(readFileSync(join(root,'packs.sqlite')),before);
  assert.equal(invoke('review',root,'codex','1',file).status,2);
  assert.equal(invoke('review',root,'claude','2',file).status,2);
  assert.equal(invoke(...apply).status,2);
  await assert.rejects(packCommand(apply,async()=>false),/approval/);
  await assert.rejects(packCommand(apply,async()=>{
    writeFileSync(file,bundle({os:[process.platform],version:2}));
    return true;
  }),/changed/i);
  assert.equal(inventory().installedVersion,null);
  writeFileSync(file,bytes);
  await packCommand(apply,async review=>review.digest===report.digest);
  assert.equal(inventory().installedVersion,1);
  assert.equal(json('inventory',root,'claude','2').installedVersion,null);
  await assert.rejects(packCommand(apply,()=>assert.fail('stale approval')),/Stale/);
  const next=bundle({os:[process.platform],version:2,permissions:['workspace.read','tests.read']});
  writeFileSync(file,next);
  const update=json('review',...common,file);
  assert.deepEqual(update.addedPermissions,['tests.read']);
  assert.equal(update.previous,report.digest);
  await packCommand(apply,async()=>true);
  assert.equal(inventory().installedVersion,2);
});

test('pack CLI rejects untrusted sources and file aliases without printing paths or input',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {linkSync}=await import('node:fs');
  const {dir,bundle,target}=fixture(t);
  const root=join(dir,'profile'), file=join(dir,'private-source');
  const key=target.publicKey.export({format:'der',type:'spki'}).toString('base64');
  const invoke=(...args)=>spawnSync(process.execPath,['apps/cli/src/main.mjs','pack',...args],{encoding:'utf8'});
  assert.equal(invoke('init',root,key).status,0);
  const deny=()=>{
    const result=invoke('review',root,'codex','2',file);
    assert.equal(result.status,2);
    assert.equal(result.stdout,'');
    assert.ok(!result.stderr.includes(dir) && !result.stderr.includes('private-source'));
  };
  deny();
  writeFileSync(file,Buffer.alloc(65537));
  deny();
  const wrong=fixture(t);
  writeFileSync(file,wrong.bundle({os:[process.platform]}));
  deny();
  writeFileSync(file,bundle({os:[process.platform]}));
  linkSync(file,join(dir,'alias'));
  deny();
});

test('export verifies the signed selection, keeps old versions and reports only public IDs',async t=>{
  const {packCommand}=await import('../apps/cli/src/pack.mjs');
  const {existsSync,readdirSync,symlinkSync,unlinkSync}=await import('node:fs');
  const {spawnSync}=await import('node:child_process');
  const {dir,target,bundle,items}=fixture(t);
  const root=join(dir,'private'),file=join(dir,'selected.json');
  await packCommand(['init',root,target.publicKey.export({format:'der',type:'spki'}).toString('base64')]);
  const run=(action,tool='codex',api='2')=>packCommand([action,root,tool,api]);
  await assert.rejects(run('export'),/No skill pack/);
  for (const tool of ['codex','claude']) {
    const apply=async version=>{
      writeFileSync(file,bundle({tool,version,os:[process.platform],items:items.slice(0,version)}));
      await packCommand(['apply',root,tool,'2',file],()=>true);
      unlinkSync(file);
    };
    await apply(1);
    await assert.rejects(run('export',tool,'1'),/Incompatible/);
    const absent=await run('verify',tool);
    assert.equal(absent.valid,false);
    assert.equal(existsSync(join(root,absent.directory)),false);
    const first=await run('export',tool);
    assert.equal(first.valid,true);
    assert.deepEqual(first.applied,[items[0].id]);
    assert.deepEqual(await run('export',tool),first);
    const previous=join(root,first.directory,items[0].id,'SKILL.md');
    const saved=readFileSync(previous,'utf8');
    assert.equal(saved,'---\nname: '+items[0].id+'\ndescription: '+JSON.stringify(items[0].content)+'\n---\n\n'+items[0].content+'\n');
    await apply(2);
    const current=await run('export',tool);
    const folder=join(root,current.directory);
    assert.deepEqual(readdirSync(folder).sort(),items.slice(0,2).map(item=>item.id).sort());
    assert.equal(readFileSync(previous,'utf8'),saved);
    const changed=join(folder,items[0].id,'SKILL.md');
    writeFileSync(changed,'private-local-value');
    unlinkSync(join(folder,items[1].id,'SKILL.md'));
    writeFileSync(join(folder,'private-local-name'),'private-local-value');
    const report=await run('export',tool);
    assert.equal(report.valid,false);
    assert.equal(report.unexpectedCount,1);
    assert.deepEqual(report.changed,[items[0].id]);
    assert.deepEqual(report.missing,[items[1].id]);
    assert.equal(readFileSync(changed,'utf8'),'private-local-value');
    const check=spawnSync(process.execPath,['apps/cli/src/main.mjs','pack','verify',root,tool,'2'],{encoding:'utf8'});
    assert.equal(check.status,1);
    assert.deepEqual(JSON.parse(check.stdout),report);
    assert.ok(!check.stdout.includes('private-local'));
    await apply(3);
    const empty=await run('verify',tool);
    symlinkSync(join(root,first.directory),join(root,empty.directory),'junction');
    await assert.rejects(run('export',tool),/Invalid export/);
    assert.equal(readFileSync(previous,'utf8'),saved);
  }
});

test('signed export selection refuses a damaged local projection or replaced signature',t=>{
  const {db,store,install,bundle}=fixture(t);
  install(bundle());
  assert.equal(store.selected().manifest.version,1);
  db.exec("UPDATE pack_items SET content='untrusted'");
  assert.throws(()=>store.selected(),/differ/);
  assert.equal(db.isTransaction,false);
  db.exec("UPDATE pack_slots SET bundle=x'FF'");
  assert.throws(()=>store.selected(),/Invalid/);
  assert.equal(db.isTransaction,false);
});

test('offline parity checks the installed projection and pinned signed bytes before switching',async t=>{
  const {cutover}=await import('../packages/runtime/src/cutover.mjs');
  const {readParity}=await import('../packages/runtime/src/cutover-parity.mjs');
  const {offlineReader,switchOfflineSkills}=await import('../packages/runtime/src/cutover-reader.mjs');
  const {db,dir,target,bundle,install,items}=fixture(t);
  target.profileKind='store-only';
  const bytes=bundle();
  install(bytes);
  const digest=data=>createHash('sha256').update(data).digest('hex');
  const manifestDigest=digest(JSON.stringify(JSON.parse(bytes).manifest));
  const schema=`CREATE TABLE parity_checkpoint(snapshot TEXT PRIMARY KEY,source TEXT,hostId TEXT,
    realmId TEXT,logicalProjectId TEXT,feature TEXT,epoch INTEGER,revision INTEGER,
    complete INTEGER,total INTEGER,position INTEGER) STRICT`;
  db.exec(schema);
  db.prepare("INSERT INTO parity_checkpoint VALUES (?,'organis',?,'fixture','demo','skills',1,0,1,1,1)")
    .run(digest(bytes),target.deviceId);
  const file=join(dir,'previous.sqlite');
  const previous=new DatabaseSync(file);
  try {
    previous.exec(schema+'; CREATE TABLE parity_rows(snapshot TEXT,payload TEXT) STRICT');
    previous.exec("INSERT INTO parity_checkpoint VALUES ('before','legacy','old','fixture','demo','skills',1,0,1,1,1)");
    previous.prepare("INSERT INTO parity_rows VALUES ('before',?)").run(
      JSON.stringify({id:'review-basics',version:'1',manifestDigest}));
  } finally { previous.close(); }
  const journal=new DatabaseSync(':memory:');
  t.after(()=>journal.close());
  const scope={feature:'skills',logicalProjectId:'demo',realmId:'fixture'};
  const api=cutover(journal,scope);
  const legacy=offlineReader(file,{source:'legacy',hostId:'old'});
  function compare(skillTarget=target) {
    const current=offlineReader(join(dir,'local.sqlite'),{source:'organis',hostId:target.deviceId,skillTarget});
    return readParity(api,scope,legacy,current);
  }
  const version=()=>db.prepare('PRAGMA data_version').get().data_version;
  const original=version();
  const pair=compare();
  assert.equal(pair.equal,true);
  assert.equal(version(),original);
  assert.ok(!JSON.stringify(pair).includes(target.deviceId));
  assert.throws(()=>compare({...target,publicKey:generateKeyPairSync('ed25519').publicKey}),/signature/);
  assert.throws(()=>compare({...target,deviceId:randomUUID()}),/checkpoint/);
  assert.throws(()=>compare({...target,tool:'claude'}),/No skill pack/);
  assert.throws(()=>compare({...target,toolApi:1}),/Incompatible/);
  db.prepare("UPDATE pack_items SET content='changed' WHERE id=?").run(items[0].id);
  assert.throws(()=>compare(),/differ/);
  db.prepare('UPDATE pack_items SET content=? WHERE id=?').run(items[0].content,items[0].id);
  db.prepare('UPDATE pack_slots SET bundle=?').run(bundle({permissions:[]}));
  assert.throws(()=>compare(),/checkpoint/);
  db.prepare('UPDATE pack_slots SET bundle=?').run(bytes);
  db.exec("INSERT INTO pack_slots SELECT device,tool,'other',bundle FROM pack_slots");
  assert.throws(()=>compare(),/inventory/);
  db.exec("DELETE FROM pack_slots WHERE id='other'");
  const options={legacy:{file,hostId:'old'},organis:{file:join(dir,'local.sqlite'),
    hostId:target.deviceId,skillTarget:target},digest:digest(bytes),target:'organis'};
  const change=(approve,overrides={})=>switchOfflineSkills(api,scope,{...options,...overrides},approve);
  const unreachable=()=>assert.fail('ineligible switch');
  assert.throws(()=>change(unreachable,{digest:digest(bundle({version:2}))}),/checkpoint/);
  assert.throws(()=>change(unreachable,{organis:{...options.organis,file}}),/checkpoint/);
  assert.throws(()=>change(()=>false),/checkpoint/);
  assert.throws(()=>change(()=>Promise.resolve(true)),/checkpoint/);
  assert.throws(()=>change(()=>{
    db.prepare('DELETE FROM pack_items WHERE id=?').run(items[0].id);
    return true;
  }),/differ/);
  assert.equal(api.status().writer,'legacy');
  db.prepare('INSERT INTO pack_items VALUES (?,?,?,?,?)').run(target.deviceId,target.tool,
    'review-basics',items[0].id,items[0].content);
  assert.throws(()=>change(()=>{
    const other=new DatabaseSync(file);
    try {
      other.exec("UPDATE parity_checkpoint SET complete=0; UPDATE parity_checkpoint SET complete=1");
    } finally { other.close(); }
    return true;
  }),/checkpoint/);
  assert.equal(api.status().epoch,1);
  assert.equal(change(decision=>{
    assert.ok(Object.isFrozen(decision));
    assert.equal(decision.digest,digest(bytes));
    assert.equal(decision.writer,'legacy');
    assert.equal(decision.target,'organis');
    assert.ok(!JSON.stringify(decision).includes(target.deviceId));
    assert.ok(!Object.hasOwn(decision,'snapshots'));
    return true;
  }).writer,'organis');
  assert.throws(()=>change(unreachable,{target:'legacy'}),/checkpoint/);
  const old=new DatabaseSync(file);
  try { old.exec('UPDATE parity_checkpoint SET epoch=2'); } finally { old.close(); }
  db.exec('UPDATE parity_checkpoint SET epoch=2');
  assert.equal(change(d=>d.target==='legacy' && d.epoch===2,{target:'legacy'}).writer,'legacy');
  assert.equal(api.status().epoch,3);
  const syncHeaders=(epoch,revision)=>{
    const old=new DatabaseSync(file);
    try {
      for (const connection of [old,db]) {
        connection.prepare('UPDATE parity_checkpoint SET epoch=?,revision=?').run(epoch,revision);
      }
    } finally { old.close(); }
  };
  syncHeaders(3,0);
  assert.throws(()=>change(()=>{
    api.begin({command:'pending',writer:'legacy',epoch:3,inputDigest:digest(bytes),decision:'approved'});
    return true;
  }),/checkpoint/);
  syncHeaders(3,1);
  assert.throws(()=>change(unreachable),/checkpoint/);
  assert.equal(api.status().writer,'legacy');
  assert.equal(api.status().uncertain,1);
});

test('a second connection changing only projected items invalidates a pending approval', t => {
  const { db, dir, store, bundle, install, items } = fixture(t);
  install(bundle());
  const next = bundle({version:2});
  const ticket = store.review(next);
  const other = new DatabaseSync(join(dir,'local.sqlite'));
  try {
    assert.throws(() => store.install(ticket, {
      approve: () => {
        other.prepare('UPDATE pack_items SET content=? WHERE id=?').run('PRIVATE',items[0].id);
        return true;
      }, reread: () => next
    }), /Installation changed/);
    assert.equal(db.isTransaction,false);
    assert.equal(store.inventory().installedVersion,1);
    assert.deepEqual(store.inventory().changed,[items[0].id]);
    assert.equal(install(next).installedVersion,2);
  } finally { other.close(); }
});

test('unexpected local names stay private and foreign slots block updates', t => {
  const { db, store, bundle, install } = fixture(t);
  const first=bundle();
  install(first);
  db.exec("INSERT INTO pack_items SELECT device,tool,id,'PRIVATE-name','PRIVATE-content' FROM pack_slots");
  const review=store.review(first);
  assert.equal(JSON.stringify(review).includes('PRIVATE'),false);
  assert.equal(review.current.unexpectedCount,1);
  assert.ok(Object.isFrozen(review.current) && Object.isFrozen(review.current.applied));
  const report=store.report(review);
  assert.equal(JSON.stringify(report).includes('PRIVATE'),false);
  assert.equal(report.unexpectedCount,1);
  const next=bundle({version:2});
  const ticket=store.review(next);
  db.exec("INSERT INTO pack_slots SELECT device,tool,'PRIVATE-slot',bundle FROM pack_slots");
  assert.throws(()=>store.inventory(),/Unexpected skill inventory/);
  assert.throws(()=>store.install(ticket,{approve:()=>true,reread:()=>next}),/Unexpected skill inventory/);
  assert.equal(db.isTransaction,false);
  assert.equal(db.prepare('SELECT count(*) n FROM pack_slots').get().n,2);
});

test('compare checks two isolated profiles against one signed choice without disclosing local details',async t=>{
  const {packCommand}=await import('../apps/cli/src/pack.mjs');
  const {spawnSync}=await import('node:child_process');
  const {dir,target,bundle,items}=fixture(t);
  const file=join(dir,'private-choice.json');
  const key=target.publicKey.export({format:'der',type:'spki'}).toString('base64');
  const make=(version,selection)=>bundle({version,items:selection,os:[process.platform]});
  const choice=make(2,items.slice(0,2));
  const profiles=[];
  for (const name of ['private-first','private-second']) {
    const root=join(dir,name);
    const identity=await packCommand(['init',root,key]);
    const dbPath=join(root,'packs.sqlite');
    const args=[root,'codex','2',file];
    const apply=async bytes=>{
      writeFileSync(file,bytes);
      await packCommand(['apply',...args],()=>true);
    };
    const compare=expected=>{
      writeFileSync(file,choice);
      const before=readFileSync(dbPath);
      const result=spawnSync(process.execPath,['apps/cli/src/main.mjs','pack','compare',...args],{encoding:'utf8'});
      assert.equal(result.status,expected==='matched'?0:1,result.stderr);
      assert.deepEqual(readFileSync(dbPath),before);
      for (const secret of [identity.deviceId,identity.fingerprint,dir,'private-',items[0].content]) {
        assert.ok(!(result.stdout+result.stderr).includes(secret));
      }
      const report=JSON.parse(result.stdout);
      assert.equal(report.status,expected);
      assert.equal(report.digest,createHash('sha256').update(choice).digest('hex'));
      return report;
    };
    assert.deepEqual(compare('empty').missing,items.slice(0,2).map(i=>i.id));
    profiles.push({compare,apply,dbPath,args});
  }
  const [one,two]=profiles;
  await one.apply(choice);
  await two.apply(make(1,[items[0],items[2]]));
  assert.equal(one.compare('matched').valid,true);
  const older=two.compare('update');
  assert.deepEqual(older.matching,[items[0].id]);
  assert.deepEqual(older.missing,[items[1].id]);
  assert.deepEqual(older.excluded,[items[2].id]);
  await two.apply(make(2,[items[0]]));
  two.compare('version-conflict');
  await two.apply(make(3,items.slice(0,2)));
  assert.equal(two.compare('newer-installed').valid,false);
  const db=new DatabaseSync(one.dbPath);
  try {
    db.prepare("UPDATE pack_items SET content='private-edit' WHERE id=?").run(items[0].id);
    db.prepare('DELETE FROM pack_items WHERE id=?').run(items[1].id);
    db.exec("INSERT INTO pack_items SELECT device,tool,id,'private-extra','private-data' FROM pack_slots");
  } finally { db.close(); }
  const damaged=one.compare('damaged');
  assert.deepEqual(damaged.changed,[items[0].id]);
  assert.deepEqual(damaged.missing,[items[1].id]);
  assert.equal(damaged.unexpectedCount,1);
  writeFileSync(file,make(2,items));
  await assert.rejects(packCommand(['compare',one.args[0],'codex','1',file]),/Incompatible/);
  writeFileSync(file,Buffer.from(choice.toString().replace('review-basics','private-extra')));
  await assert.rejects(packCommand(['compare',...one.args]),/signature/);
});

test('recover a hot journal without replaying the approved update or touching another profile',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {packCommand}=await import('../apps/cli/src/pack.mjs');
  const {dir,bundle,target,items}=fixture(t);
  const key=target.publicKey.export({format:'der',type:'spki'}).toString('base64');
  const a=join(dir,'a'), b=join(dir,'b'), selection=join(dir,'selection.json');
  const old=bundle({os:[process.platform],items:items.slice(0,1)});
  const update=bundle({os:[process.platform],version:2,items:items.slice(1)});
  writeFileSync(selection,old);
  for (const profile of [a,b]) {
    await packCommand(['init',profile,key]);
    await packCommand(['apply',profile,'codex','2',selection],()=>true);
  }
  const file=join(a,'packs.sqlite');
  const peer=readFileSync(join(b,'packs.sqlite'));
  const journal=interruptInstall(spawnSync,file,update);
  const cli=(...args)=>spawnSync(process.execPath,['apps/cli/src/main.mjs','pack',...args],{encoding:'utf8',timeout:15000});
  const args=[a,'codex','2'];
  const before=cli('inventory',...args);
  assert.equal(before.status,2);
  assert.match(before.stderr,/organis pack recover/);
  assert.ok(!before.stderr.includes(a));
  assert.deepEqual(readFileSync(file+'-journal'),journal);
  const recovered=cli('recover',...args);
  assert.equal(recovered.status,0,recovered.stderr);
  const report=JSON.parse(recovered.stdout);
  assert.equal(report.installedVersion,1);
  assert.deepEqual(report.applied,[items[0].id]);
  assert.equal(report.deviceId,undefined);
  assert.equal(JSON.parse(cli('compare',...args,selection).stdout).valid,true);
  assert.deepEqual(readFileSync(join(b,'packs.sqlite')),peer);
  writeFileSync(selection,update);
  await assert.rejects(packCommand(['apply',...args,selection],()=>false),/approval/);
  assert.equal((await packCommand(['inventory',...args])).installedVersion,1);
  await packCommand(['apply',...args,selection],()=>true);
  assert.equal((await packCommand(['inventory',...args])).installedVersion,2);
  assert.equal((await packCommand(['inventory',b,'codex','2'])).installedVersion,1);
});

test('a partial profile never regains an empty version history during apply or recovery',async t=>{
  const {packCommand}=await import('../apps/cli/src/pack.mjs');
  const {dir,bundle,target}=fixture(t);
  const root=join(dir,'profile'),selection=join(dir,'selection.json');
  const key=target.publicKey.export({format:'der',type:'spki'}).toString('base64');
  await packCommand(['init',root,key]);
  const args=[root,'codex','2'];
  const apply=['apply',...args,selection];
  writeFileSync(selection,bundle({os:[process.platform],version:2}));
  await packCommand(apply,()=>true);
  const file=join(root,'packs.sqlite');
  const db=new DatabaseSync(file);
  try { db.exec('DROP TABLE pack_items; DROP TABLE pack_slots'); } finally { db.close(); }
  const prior=readFileSync(file);
  writeFileSync(selection,bundle({os:[process.platform]}));
  await assert.rejects(packCommand(apply,()=>true),/Incomplete/);
  await assert.rejects(packCommand(['recover',...args]),/Incomplete/);
  assert.deepEqual(readFileSync(file),prior);
});

test('recover diagnoses an inconsistent projection without changing it or exposing local names',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {packCommand}=await import('../apps/cli/src/pack.mjs');
  const {dir,bundle,target}=fixture(t);
  const root=join(dir,'profile'),selection=join(dir,'selection.json');
  const key=target.publicKey.export({format:'der',type:'spki'}).toString('base64');
  const identity=await packCommand(['init',root,key]);
  const args=[root,'codex','2'];
  writeFileSync(selection,bundle({os:[process.platform]}));
  await packCommand(['apply',...args,selection],()=>true);
  const file=join(root,'packs.sqlite');
  const db=new DatabaseSync(file);
  try {
    db.exec("UPDATE pack_items SET id='private-extra',content='private-body' WHERE id='check-tests'");
  } finally { db.close(); }
  const before=readFileSync(file);
  const cli=(...argv)=>spawnSync(process.execPath,['apps/cli/src/main.mjs','pack',...argv],{encoding:'utf8'});
  const result=cli('recover',...args);
  assert.equal(result.status,1,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.valid,false);
  assert.deepEqual(report.missing,['check-tests']);
  assert.equal(report.unexpectedCount,1);
  for (const value of ['private-extra','private-body',identity.deviceId,root]) {
    assert.ok(!(result.stdout+result.stderr).includes(value));
  }
  assert.equal(cli('recover',...args,selection).status,2);
  assert.deepEqual(readFileSync(file),before);
  for (const cmd of ['recover','compare']) assert.equal(cli(cmd,'--help').status,0);
});

function interruptInstall(spawnSync,file,update) {
  const db=new DatabaseSync(file);
  try { db.exec('CREATE TABLE pressure(data BLOB)'); } finally { db.close(); }
  const child=spawnSync(process.execPath,['tests/fixtures/pack-interrupt.mjs'],{
    input:JSON.stringify({file,update:update.toString('base64')}),encoding:'utf8',timeout:15000});
  assert.equal(child.status,77,child.stderr);
  const journal=readFileSync(file+'-journal');
  assert.ok(journal.length>512 && journal[0]!==0);
  return journal;
}

test('a recovered CLI profile must match the independently pinned device and signer in both directions',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {packCommand}=await import('../apps/cli/src/pack.mjs');
  const {cutover,resumeCutover}=await import('../packages/runtime/src/cutover.mjs');
  const {switchOfflineSkills}=await import('../packages/runtime/src/cutover-reader.mjs');
  const {dir,bundle,target,items,open}=fixture(t);
  const profile=join(dir,'profile'), path=join(profile,'packs.sqlite'), file=join(dir,'old.sqlite');
  const selection=join(dir,'bundle.json');
  const pinned=target.publicKey.export({format:'der',type:'spki'}).toString('base64');
  const {deviceId}=await packCommand(['init',profile,pinned]);
  const bytes=bundle({os:[process.platform],items:items.slice(0,1)});
  writeFileSync(selection,bytes);
  await packCommand(['apply',profile,'codex','2',selection],()=>true);
  interruptInstall(spawnSync,path,bundle({os:[process.platform],version:2}));
  const recovered=await packCommand(['recover',profile,'codex','2']);
  assert.equal(recovered.installedVersion,1);
  assert.equal(recovered.valid,true);

  const journal=join(dir,'authority.sqlite'), witness=join(dir,'witness.sqlite');
  let owner=open(journal), pin=open(witness);
  const scope={realmId:'fixture',logicalProjectId:'demo',feature:'skills'};
  let gate=cutover(owner,scope,pin);
  const old=open(file), current=open(path);
  const hash=data=>createHash('sha256').update(data).digest('hex');
  const digest=hash(bytes), manifestDigest=hash(JSON.stringify(JSON.parse(bytes).manifest));
  for (const [db,source,host,snapshot] of [[old,'legacy','old','before'],[current,'organis',deviceId,digest]]) {
    db.exec(`CREATE TABLE parity_checkpoint(snapshot TEXT PRIMARY KEY,source TEXT,hostId TEXT,
      realmId TEXT,logicalProjectId TEXT,feature TEXT,epoch INTEGER,revision INTEGER,
      complete INTEGER,total INTEGER,position INTEGER) STRICT`);
    db.prepare("INSERT INTO parity_checkpoint VALUES (?,?,?,'fixture','demo','skills',1,0,1,1,1)")
      .run(snapshot,source,host);
  }
  old.exec('CREATE TABLE parity_rows(snapshot TEXT,payload TEXT) STRICT');
  old.prepare("INSERT INTO parity_rows VALUES ('before',?)")
    .run(JSON.stringify({id:'review-basics',version:'1',manifestDigest}));
  const skillTarget={...target,deviceId,os:process.platform};
  const change=(target,approve)=>switchOfflineSkills(gate,scope,{
    legacy:{file,hostId:'old'},organis:{file:path,hostId:deviceId,skillTarget},digest,target
  },approve);
  const refuse=()=>assert.fail('unexpected approval prompt');
  const set=current.prepare('UPDATE pack_profile SET device=?,signer=? WHERE id=1');
  for (const kind of ['store-only','unknown',null]) {
    skillTarget.profileKind=kind;
    assert.throws(()=>change('organis',refuse),/checkpoint/);
  }
  delete skillTarget.profileKind;
  set.run(randomUUID(),pinned);
  assert.throws(()=>change('organis',refuse),/checkpoint/);
  set.run(deviceId,generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64'));
  assert.throws(()=>change('organis',refuse),/checkpoint/);
  set.run(deviceId,pinned);
  assert.equal(change('organis',review=>review.digest===digest && review.epoch===1).writer,'organis');
  const request={writer:'organis',epoch:2,decision:'approved',command:'upgrade',inputDigest:digest};
  const {attempt,dispatch}=gate.begin(request);
  assert.equal(dispatch,true);
  owner.close();
  pin.close();
  owner=open(journal);
  pin=open(witness);
  gate=resumeCutover(owner,scope,pin);
  assert.equal(gate.begin(request).dispatch,false);
  const refresh=()=>{
    const {epoch,revision}=gate.status();
    for(const db of [old,current]) db.prepare('UPDATE parity_checkpoint SET epoch=?,revision=?').run(epoch,revision);
  };
  refresh();
  assert.throws(()=>change('legacy',refuse),/checkpoint/);
  assert.equal(gate.reconcile({...request,attempt,outcome:'not-applied'}),true);
  refresh();
  set.run(randomUUID(),pinned);
  assert.throws(()=>change('legacy',refuse),/checkpoint/);
  set.run(deviceId,pinned);
  assert.equal(change('legacy',review=>review.target==='legacy' && review.epoch===2).epoch,3);
  assert.throws(()=>gate.begin(request),/stale/);
  assert.equal(gate.begin({...request,writer:'legacy',epoch:3}).dispatch,false);
  refresh();
  current.exec('DELETE FROM pack_profile');
  assert.throws(()=>change('organis',refuse),/checkpoint/);
  current.exec('DROP TABLE pack_profile');
  assert.throws(()=>change('organis',refuse),/checkpoint/);
  current.exec('CREATE TABLE pack_profile(id INTEGER,device TEXT,signer TEXT)');
  const insert=current.prepare('INSERT INTO pack_profile VALUES (1,?,?)');
  insert.run(deviceId,pinned);
  insert.run(deviceId,pinned);
  assert.throws(()=>change('organis',refuse),/checkpoint/);
  assert.equal(gate.status().writer,'legacy');
});
