// Only open trusted, offline SQLite snapshots. Never attach a writable
// operational store or create a checkpoint in response to a comparison.
import {statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {sessionSnapshot} from './session-directory.mjs';
import {createHash} from 'node:crypto';
import {claimSnapshotReader} from './local-claim.mjs';
import {readParity,readProjectParity} from './cutover-parity.mjs';
import {recallPreview,validRecallPage,validRecallTerms} from './recall.mjs';
import {readRecallRows,inspectHandoffs} from './task-memory.mjs';
import {readSkillSnapshot} from './skill-pack.mjs';
import {DatabaseSync} from 'node:sqlite';
import {SCHEMA_VERSION, RUN_STATES} from './contracts.mjs';

function check(ok) {
  if (!ok) throw new Error('Missing or inconsistent source checkpoint');
}

function control(db, header) {
  check(header.source==='organis' && header.feature==='control' &&
    db.prepare('PRAGMA user_version').get().user_version===SCHEMA_VERSION);
  const {position}=db.prepare('SELECT coalesce(max(sequence),0) AS position FROM events').get();
  check(position===header.position);
  const result=[];
  const statement=db.prepare(`
    SELECT e.run_id AS id,r.state,r.ownership_retained AS retained,
      json_extract(e.data,'$.binding.taskId')=r.task_id AS bound,
      (SELECT count(*) FROM events c WHERE c.run_id=e.run_id AND c.type='run_created') AS creations,
      (SELECT min(sequence) FROM events c WHERE c.run_id=e.run_id) AS first,
      e.sequence AS creation,
      (SELECT max(sequence) FROM events c WHERE c.run_id=e.run_id) AS sequence
    FROM events e LEFT JOIN runs r ON r.id=e.run_id
    WHERE e.type='run_created'
      AND json_extract(e.data,'$.binding.hostId')=?
      AND json_extract(e.data,'$.binding.realmId')=?
      AND json_extract(e.data,'$.binding.logicalProjectId')=?
    LIMIT 100001`);
  for (const row of statement.iterate(header.hostId,header.realmId,header.logicalProjectId)) {
    check(row.bound===1 && row.creations===1 && row.first===row.creation &&
      row.retained===0 && RUN_STATES.includes(row.state) && result.length<header.total);
    result.push({id:row.id,state:row.state,sequence:row.sequence});
  }
  return result;
}

function skills(db,header,target) {
  check(header.feature==='skills' && header.total===1 && header.hostId===target.deviceId);
  // Bind the actual CLI configuration, not just a still-valid signed slot.
  // Only the trusted adapter can select a store-only fixture.
  const kind=target.profileKind===undefined ? 'cli' : target.profileKind;
  const profile=db.prepare("SELECT type FROM main.sqlite_schema WHERE name='pack_profile' COLLATE NOCASE").get();
  if (kind==='store-only') {
    check(!profile);
  } else {
    check(kind==='cli' && profile?.type==='table');
    const rows=db.prepare('SELECT id,device,signer FROM main.pack_profile LIMIT 2').all();
    check(rows.length===1 && rows[0].id===1 && rows[0].device===target.deviceId &&
      rows[0].signer===target.publicKey.export({format:'der',type:'spki'}).toString('base64'));
  }
  const {manifest,digest}=readSkillSnapshot(db,target);
  check(header.snapshot===digest && header.position===manifest.version);
  const manifestDigest=createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  return [{id:manifest.id,version:String(manifest.version),manifestDigest}];
}

function handoffs(db,header) {
  check(header.feature==='handoff');
  return inspectHandoffs(db,header);
}

function exported(db,header) {
  const rows=[];
  const entries=db.prepare(`SELECT payload FROM parity_rows
    WHERE snapshot=? LIMIT 100001`);
  for (const row of entries.iterate(header.snapshot)) {
    check(rows.length<header.total && typeof row.payload==='string' && row.payload.length<=2048);
    let item;
    try { item=JSON.parse(row.payload); } catch { check(false); }
    check(JSON.stringify(item)===row.payload);
    rows.push(item);
  }
  return rows;
}

// The adapter and host are fixed at provisioning. An incoming snapshot
// cannot choose the backend or substitute an export for native runtime data.
export function offlineReader(file,{source,hostId,nativeControl=false,nativeHandoff=false,skillTarget,claimTarget}) {
  const nativeSkills=skillTarget!==undefined;
  const nativeClaims=claimTarget!==undefined;
  const modes=[nativeControl,nativeHandoff,nativeSkills,nativeClaims].filter(Boolean).length;
  check(['legacy','organis'].includes(source) && typeof hostId==='string' && hostId.length>0 &&
    typeof nativeControl==='boolean' && typeof nativeHandoff==='boolean' &&
    modes<=1 && (!modes || source==='organis'));
  if (nativeSkills) check(skillTarget?.deviceId===hostId);
  if (nativeClaims) check(claimTarget?.target===hostId);
  const claims=nativeClaims ? claimSnapshotReader(claimTarget) : null;
  const target=nativeSkills ? Object.freeze({...skillTarget}) : null;
  return checkpoint=>readFileView(file,source,hostId,checkpoint,(db,h)=>{
    let rows;
    if (nativeControl) rows=control(db,h);
    else if (nativeSkills) rows=skills(db,h,target);
    else if (nativeHandoff) rows=handoffs(db,h);
    else if (claims) rows=claims(db,h);
    else rows=exported(db,h);
    return view(h,rows);
  });
}

function view(h,rows) {
  check(rows.length===h.total);
  return {source:h.source,realmId:h.realmId,logicalProjectId:h.logicalProjectId,
    feature:h.feature,revision:h.revision,epoch:h.epoch,complete:true,count:h.total,rows};
}

function readFileView(file,source,hostId,{realmId,logicalProjectId,feature,epoch,revision},read) {
  check(typeof hostId==='string' && hostId.length>0);
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    const headers=db.prepare(`SELECT snapshot,source,hostId,realmId,logicalProjectId,feature,
      epoch,revision,complete,total,position FROM parity_checkpoint
      WHERE realmId=? AND logicalProjectId=? AND feature=? LIMIT 2`)
      .all(realmId,logicalProjectId,feature);
    check(headers.length===1);
    const h=headers[0];
    check(h.hostId===hostId && h.source===source && h.complete===1 &&
      h.epoch===epoch && h.revision===revision && typeof h.snapshot==='string' &&
      h.snapshot.length>0 && Number.isSafeInteger(h.total) && h.total>=0 && h.total<=100000);
    check(h.realmId===realmId && h.logicalProjectId===logicalProjectId && h.feature===feature);
    return read(db,h);
  } finally { db.close(); }
}

const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid=value=>typeof value==='string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

function observeSources(sources,connections) {
  // Keep each observer outside the read transaction. SQLite data_version
  // is meaningful only when compared on the same open connection.
  return sources.map(({file})=>{
    const identity=()=>statSync(file,{bigint:true});
    const {dev,ino}=identity();
    const db=new DatabaseSync(file,{readOnly:true});
    connections.push(db);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const version=db.prepare('PRAGMA data_version');
    const initial=version.get().data_version;
    return ()=>{
      const current=identity();
      return current.dev===dev && current.ino===ino && version.get().data_version===initial;
    };
  });
}

// For frozen offline copies only. The trusted host supplies an independently
// reviewed package digest and authorizes exactly one direction synchronously.
// Never hand raw change snapshots to the approval callback.
export function switchOfflineSkills(authority,{realmId,logicalProjectId,feature},
  {legacy,organis,digest,target},approve) {
  check(feature==='skills');
  return switchFrozen(authority,{realmId,logicalProjectId,feature},{legacy,organis,digest,target},approve);
}

// Pin the reviewed parity digest, including scope, epoch and revision.
// Native mode is chosen by feature and cannot be replaced by exported rows.
export function switchOfflineRecords(authority,{realmId,logicalProjectId,feature},
  {legacy,organis,digest,target},approve) {
  check(['handoff','control','approval'].includes(feature));
  return switchFrozen(authority,{realmId,logicalProjectId,feature},{legacy,organis,digest,target},approve);
}

function distinctFiles(files) {
  const identities=files.map(file=>{
    check(typeof file==='string' && isAbsolute(file));
    const stat=statSync(file,{bigint:true});
    check(stat.isFile() && stat.ino>0n);
    return String(stat.dev)+'/'+String(stat.ino);
  });
  check(new Set(identities).size===files.length);
}

function switchFrozen(authority,{realmId,logicalProjectId,feature},
  {legacy,organis,digest,target},approve) {
  check(typeof digest==='string' && /^[a-f0-9]{64}$/.test(digest) &&
    typeof approve==='function' && ['legacy','organis'].includes(target));
  const scope={realmId,logicalProjectId,feature};
  const files=[legacy.file,organis.file];
  distinctFiles(files);
  const oldHost=legacy.hostId,host=organis.hostId;
  const selection=feature==='skills' ? Object.freeze({...organis.skillTarget}) : null;
  if (selection) check(selection.deviceId===host);
  const binding=feature==='approval' ? Object.freeze({...organis.claimTarget}) : null;
  if (binding) check(binding.target===host && binding.realmId===realmId &&
    binding.logicalProjectId===logicalProjectId);
  const claims=binding && claimSnapshotReader(binding);
  let approvalRows;
  const before=offlineReader(files[0],{source:'legacy',hostId:oldHost});
  const after=checkpoint=>readFileView(files[1],'organis',host,checkpoint,(db,h)=>{
    if (claims) {
      approvalRows=claims(db,h);
      return view(h,approvalRows);
    }
    if (!selection) return view(h,feature==='handoff' ? handoffs(db,h) : control(db,h));
    check(h.snapshot===digest);
    return view(h,skills(db,h,selection));
  });
  const connections=[];
  try {
    const unchanged=observeSources(files.map(file=>({file})),connections);
    const inspect=()=>{
      const pair=readParity(authority,scope,before,after);
      check(pair.equal && !pair.blocked && unchanged.every(test=>test()));
      return pair.snapshots;
    };
    const first=inspect().organis;
    if (!selection) check(first.digest===digest);
    const {writer}=authority.status();
    check(writer!==target);
    const decision=Object.freeze({...scope,writer,target,epoch:first.epoch,revision:first.revision,
      ...(binding ? {controller:binding.controller,generation:binding.generation} : {}),
      ...(selection ? {tool:selection.tool} : {count:first.count,hostId:host,legacyHostId:oldHost}),digest});
    check(approve(decision)===true);
    const fresh=inspect();
    check(fresh.organis.digest===first.digest && fresh.organis.epoch===first.epoch &&
      fresh.organis.revision===first.revision);
    return authority.change(target,fresh,approvalRows);
  } finally {
    for (const db of connections) db.close();
  }
}

// Supply every SQLite input used by the trusted adapters, including any
// registry. Observe them across the entire sweep, not just one feature.
export async function readOfflineProjectParity(project,authorities,sources,inspect) {
  check(Array.isArray(sources) && sources.length>=2 && sources.length<=32);
  const connections=[];
  try {
    const unchanged=observeSources(Array.from(sources),connections);
    const report=await readProjectParity(project,authorities,inspect);
    if (!unchanged.every(checkSource=>checkSource())) throw new Error('Project source is stale');
    return report;
  } finally {
    for (const db of connections) db.close();
  }
}

// Match the one-shot CLI summary search, including dismissals and byte cost.
// The query is bound even when both views contain zero results.
export async function readSearchParity(authority,scope,inputs) {
  return (await summaryEvidence(authority,scope,inputs)).pair;
}

async function summaryEvidence(authority,scope,{legacy,organis,request}) {
  const {realmId,logicalProjectId,feature}=scope;
  check(feature==='search' && request && Object.keys(request).every(key=>
    ['taskId','query','byteBudget','automatic','selected','dismissed','matchAll','alternatives','latestFailure','candidatePage'].includes(key)));
  const {taskId,query,byteBudget,automatic=false,selected=[],dismissed=[],matchAll=false,alternatives=[],latestFailure=false,candidatePage}=request;
  check(validRecallPage(automatic,candidatePage) && validRecallTerms(automatic,matchAll,alternatives));
  check(uuid(taskId) && typeof query==='string' && query.trim() && query.isWellFormed() &&
    query.length<=1024 && Number.isSafeInteger(byteBudget) && byteBudget>=2 && byteBudget<=65536 &&
    typeof automatic==='boolean' && typeof latestFailure==='boolean' && (!latestFailure || automatic) && [selected,dismissed].every(ids=>Array.isArray(ids) &&
      ids.length<=256 && Array.from(ids).every(uuid) && new Set(ids).size===ids.length) &&
    (automatic ? !selected.length : selected.length>0));
  const guided=matchAll || alternatives.length>0;
  const fields=[realmId,logicalProjectId,taskId,query,byteBudget,automatic,selected,dismissed];
  const key=sha(candidatePage>1 ? ['summary-v5',...fields,matchAll,alternatives,latestFailure,candidatePage] :
    latestFailure ? ['summary-v4',...fields,matchAll,alternatives,true] :
    automatic && dismissed.length ? ['summary-v3',...fields,matchAll,alternatives] :
    guided ? ['summary-v2',...fields,matchAll,alternatives] : ['summary-v1',...fields]);
  const {revision,epoch}=authority.status();
  const checkpoint={realmId,logicalProjectId,feature,revision,epoch};
  const sources=[{file:legacy.file,hostId:legacy.hostId},{file:organis.file,hostId:organis.hostId}];
  const connections=[];
  try {
    const unchanged=observeSources(sources,connections);
    const before=readFileView(sources[0].file,'legacy',sources[0].hostId,checkpoint,(db,h)=>{
      check(h.snapshot===key && h.total<=256);
      return view(h,exported(db,h));
    });
    const {header,relatedTasks,candidates}=readFileView(sources[1].file,'organis',sources[1].hostId,
      checkpoint,(db,h)=>{
        check(h.snapshot===key && h.total<=256);
        const last=db.prepare('SELECT coalesce(max(seq),0) AS n FROM task_memory WHERE realm=? AND project=?')
          .get(realmId,logicalProjectId).n;
        check(last===h.position);
        const records=readRecallRows(db,h,taskId,selected,query,dismissed,latestFailure,candidatePage);
        check(automatic || records.candidates.length===selected.length);
        return {header:h,...records};
      });
    const controller=new AbortController();
    let rows;
    const preview=recallPreview({realmId,logicalProjectId,signal:controller.signal,
      readers:{summary:()=>candidates},countTokens:Buffer.byteLength,render:items=>{
        rows=items.map(({eventId,taskId,text,reason},rank)=>({id:eventId,rank,
          contentDigest:sha([key,taskId,text,reason.matches,reason.linked,reason.verified,
            ...(guided?[reason.alternative??null]:[]),
            ...(reason.unresolvedCount?[['open-items',reason.unresolvedCount,
              reason.omittedUnresolved,reason.matchedOmitted===true]]:[]),
            ...(reason.superseded?[['superseded',reason.previousVerification]]:[]),
            ...(reason.omittedFields?[['omitted-fields',reason.omittedFields,reason.matchedOmitted===true]]:[])])}));
      }});
    try {
      for (const id of dismissed) preview.dismiss(id);
      await preview.search({query,budget:byteBudget,automatic,selected:[...selected],relatedTasks,matchAll,alternatives});
      const current=authority.status();
      if (current.revision!==revision || current.epoch!==epoch) throw new Error('Search checkpoint is stale');
      if (!unchanged.every(checkSource=>checkSource())) throw new Error('Search source is stale');
      const after=view(header,rows);
      return {key,pair:readParity(authority,checkpoint,()=>before,()=>after)};
    } finally { controller.abort(); }
  } finally {
    for (const db of connections) db.close();
  }
}

// Only trusted, frozen copies with a common checkpoint. Never resolve a
// live path from either database or grant resume based on a match.
export function readDirectoryParity(authority,scope,inputs) {
  return directoryEvidence(authority,scope,inputs).pair;
}

function directoryEvidence(authority,scope,{legacy,organis,request}) {
  const {realmId,logicalProjectId,feature}=scope;
  check(feature==='search' && request && !Array.isArray(request) &&
    Object.keys(request).every(k=>['query','limit','provider'].includes(k)));
  const {hostId,checkoutId,registrationId}=organis;
  const {query,limit=100,provider}=request;
  const binding={realmId,logicalProjectId,hostId,checkoutId,registrationId};
  const key=sha(['directory-v1',realmId,logicalProjectId,hostId,checkoutId,registrationId,
    query,limit,provider??null]);
  const pair=readParity(authority,scope,
    checkpoint=>readFileView(legacy.file,'legacy',legacy.hostId,checkpoint,(db,h)=>{
      check(h.snapshot===key && h.total<=limit);
      return view(h,exported(db,h));
    }),
    checkpoint=>readFileView(organis.registry,'organis',hostId,checkpoint,(registry,r)=>{
      check(r.snapshot===key && r.total<=limit);
      const links=registry.prepare(`SELECT host_id,realm,logical,checkout
        FROM checkout_links JOIN projects ON registration=id AND checkout_links.identity=projects.identity
        CROSS JOIN local_registry WHERE registration=? LIMIT 2`).all(registrationId);
      check(links.length===1 && links[0].host_id===hostId && links[0].realm===realmId &&
        links[0].logical===logicalProjectId && links[0].checkout===checkoutId);
      return readFileView(organis.file,'organis',hostId,checkpoint,(runtime,h)=>{
        check(h.snapshot===key && h.total===r.total && h.position===r.position &&
          h.position===runtime.prepare('SELECT coalesce(max(sequence),0) AS n FROM events').get().n);
        const hits=sessionSnapshot(runtime,registry,binding,{query,limit,provider});
        return view(h,hits.map(({provider:agent,sessionId,title,updatedAt},rank)=>({
          id:sha([agent,sessionId]),rank,contentDigest:sha([key,title,updatedAt])
        })));
      });
    }));
  return {key,pair};
}

// One search writer covers both recall and the session directory. Keep
// request keys inside the combined digest even when neither query hits.
export function reviewOfflineSearch(authority,scope,inputs) {
  return frozenSearch(authority,scope,inputs);
}

export function switchOfflineSearch(authority,scope,inputs,approve) {
  const {target,digest}=inputs;
  check(['legacy','organis'].includes(target) && typeof digest==='string' &&
    /^[0-9a-f]{64}$/.test(digest) && typeof approve==='function');
  return frozenSearch(authority,scope,inputs,{target,digest,approve});
}

async function frozenSearch(authority,{realmId,logicalProjectId,feature},inputs,change) {
  check(feature==='search');
  const scope={realmId,logicalProjectId,feature};
  const {summary,directory}=structuredClone({summary:inputs.summary,directory:inputs.directory});
  check(summary && directory && summary.legacy.hostId===directory.legacy.hostId &&
    summary.organis.hostId===directory.organis.hostId);
  const files=[summary.legacy.file,summary.organis.file,directory.legacy.file,
    directory.organis.file,directory.organis.registry];
  distinctFiles(files);
  const connections=[];
  try {
    const unchanged=observeSources(files.map(file=>({file})),connections);
    const {epoch,revision,writer}=authority.status();
    const hostId=summary.organis.hostId,legacyHostId=summary.legacy.hostId;
    async function inspect() {
      const recall=await summaryEvidence(authority,scope,summary);
      const sessions=directoryEvidence(authority,scope,directory);
      const sides={};
      for (const source of ['legacy','organis']) {
        const parts=[recall,sessions].map(({key,pair})=>{
          const row=pair.snapshots[source];
          check(pair.equal && !pair.blocked && row.epoch===epoch && row.revision===revision);
          return [key,row.count,row.digest];
        });
        sides[source]={...scope,epoch,revision,source,complete:true,count:parts[0][1]+parts[1][1],
          digest:sha(['combined-search-v1',hostId,legacyHostId,...parts])};
      }
      const result=authority.compare(sides);
      check(result.equal && !result.blocked && unchanged.every(test=>test()));
      return {sides,review:Object.freeze({...scope,epoch,revision,writer,hostId,legacyHostId,
        summaryCount:recall.pair.snapshots.organis.count,directoryCount:sessions.pair.snapshots.organis.count,
        digest:sides.organis.digest})};
    }
    const {review,sides:initial}=await inspect();
    const current=authority.compare(initial);
    check(current.equal && !current.blocked && unchanged.every(test=>test()));
    if (!change) return review;
    const {target,digest,approve}=change;
    check(writer!==target && digest===review.digest && unchanged.every(test=>test()));
    check(approve(Object.freeze({...review,target}))===true);
    const {sides}=await inspect();
    check(sides.organis.digest===digest && unchanged.every(test=>test()));
    return authority.change(target,sides);
  } finally {
    for (const db of connections) db.close();
  }
}
