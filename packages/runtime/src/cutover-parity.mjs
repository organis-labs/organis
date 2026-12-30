// Trusted adapters export an independent, complete logical view from each
// client at the authority's journal position. No command or raw payloads.
import {createHash} from 'node:crypto';

const values = (...options) => value => options.includes(value);
const token = value => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const index = value => Number.isSafeInteger(value) && value >= 0;
const formats = new Map([
  ['control', {state:values('queued','running','awaiting_approval','cancelling','interrupted','blocked','completed','failed','cancelled'),sequence:index}],
  ['search', {rank:index,contentDigest:hash}],
  ['handoff', {sequence:index,contentDigest:hash}],
  ['skills', {version:token,manifestDigest:hash}],
  ['approval', {decision:values('approved','denied','expired','cancelled','revoked'),inputDigest:hash}]
]);

function requireValid(condition) {
  if (!condition) throw new Error('Invalid or incomplete parity export');
}
function exact(record, fields) {
  requireValid(record && Object.getPrototypeOf(record) === Object.prototype &&
    Reflect.ownKeys(record).length === fields.length && fields.every(key =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(record,key) ?? {},'value')));
}

export function paritySnapshot(scope,source,view) {
  const {realmId,logicalProjectId,feature}=scope;
  const {revision,epoch}=scope;
  const format=formats.get(feature);
  const fields=Object.keys(format);
  exact(view,['source','realmId','logicalProjectId','feature','revision','epoch','complete','count','rows']);
  requireValid(view.source===source && view.realmId===realmId &&
    view.logicalProjectId===logicalProjectId && view.feature===feature &&
    view.revision===revision && view.epoch===epoch && view.complete===true &&
    index(view.count) && view.count<=100000 && Array.isArray(view.rows) && view.count===view.rows.length);
  const rows=new Map();
  const ranks=new Set();
  for (const row of view.rows) {
    exact(row,['id',...fields]);
    requireValid(token(row.id) && !rows.has(row.id) && fields.every(k=>format[k](row[k])));
    if (feature==='search') {
      requireValid(row.rank<view.count && !ranks.has(row.rank));
      ranks.add(row.rank);
    }
    rows.set(row.id,fields.map(k=>row[k]));
  }
  requireValid(rows.size===view.count);
  const digest=createHash('sha256');
  digest.update(JSON.stringify(['parity-v1',realmId,logicalProjectId,feature,revision,epoch,rows.size]));
  for (const key of [...rows.keys()].sort()) digest.update(JSON.stringify([key,...rows.get(key)]));
  return Object.freeze({source,realmId,logicalProjectId,feature,revision,epoch,
    complete:true,count:rows.size,digest:digest.digest('hex')});
}

// Each reader receives the same immutable checkpoint. The final compare
// detects a command or ownership change during either read. change() must
// still check the snapshots again in its own write transaction.
export function readParity(authority,scope,readLegacy,readOrganis) {
  const {realmId,logicalProjectId,feature}=scope;
  requireValid(token(realmId) && token(logicalProjectId) && formats.has(feature) &&
    typeof readLegacy==='function' && typeof readOrganis==='function' && readLegacy!==readOrganis);
  const {revision,epoch}=authority.status();
  const checkpoint=Object.freeze({realmId,logicalProjectId,feature,revision,epoch});
  const legacy=paritySnapshot(checkpoint,'legacy',readLegacy(checkpoint));
  const organis=paritySnapshot(checkpoint,'organis',readOrganis(checkpoint));
  const snapshots=Object.freeze({legacy,organis});
  return Object.freeze({...authority.compare(snapshots),snapshots});
}

// A report is evidence for review only. Never return snapshots suitable for
// change(), or expose a mutating method to a comparison adapter.
export async function readProjectParity(project,authorities,inspect) {
  const {realmId,logicalProjectId}=project;
  requireValid(token(realmId) && token(logicalProjectId) && typeof inspect==='function');
  const features=[...formats.keys()];
  exact(authorities,features);
  const checks=features.map(feature=>{
    const {status,compare}=authorities[feature];
    const scope=Object.freeze({realmId,logicalProjectId,feature});
    return {scope,reader:Object.freeze({status,compare}),start:status()};
  });
  const reports=[];
  for (const {scope,reader,start} of checks) {
    const {snapshots}=await inspect(reader,scope);
    const {legacy,organis}=snapshots;
    for (const side of [legacy,organis]) {
      requireValid(side.realmId===realmId && side.logicalProjectId===logicalProjectId &&
        side.feature===scope.feature && side.epoch===start.epoch && side.revision===start.revision);
    }
    const {equal,blocked}=reader.compare(snapshots);
    reports.push(Object.freeze({feature:scope.feature,writer:start.writer,
      epoch:start.epoch,revision:start.revision,legacyCount:legacy.count,
      organisCount:organis.count,equal,blocked}));
  }
  for (const {reader,start} of checks) {
    const end=reader.status();
    if (end.epoch!==start.epoch || end.revision!==start.revision ||
        end.writer!==start.writer || end.uncertain!==start.uncertain) {
      throw new Error('Project comparison is stale');
    }
  }
  return Object.freeze({equal:reports.every(r=>r.equal),blocked:reports.some(r=>r.blocked),
    features:Object.freeze(reports)});
}
