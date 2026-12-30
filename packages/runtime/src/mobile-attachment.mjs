import {createHash,randomUUID} from 'node:crypto';
import {RuntimeError} from './contracts.mjs';

function check(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT','Invalid room attachment.');
}
function context(scope,participantId,commandId) {
  return JSON.stringify([scope.realmId,scope.logicalProjectId,scope.ownerHostId,
    scope.roomId,participantId,commandId]);
}
function verifyProject(scope,vault) {
  check(scope.realmId===vault.realmId && scope.logicalProjectId===vault.logicalProjectId);
}
function file(type,bytes) {
  check(['application/octet-stream','image/png','image/jpeg'].includes(type) &&
    bytes instanceof Uint8Array && bytes.length>0 && bytes.length<=2*1024*1024);
}
// A sealed compact envelope is ASCII, so offsets are also byte counts.
export const partSize=64*1024;
export const maxEnvelope=8*1024*1024;
export function partDigest(data) {
  check(typeof data==='string' && data.length>0 && data.length<=partSize && /^[A-Za-z0-9_.-]+$/.test(data));
  return createHash('sha256').update(data).digest('hex');
}
export function blobDigest(envelope) {
  check(typeof envelope==='string' && envelope.length>0 && envelope.length<=maxEnvelope &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(envelope));
  return createHash('sha256').update(envelope).digest('hex');
}
// The sealed wrapper binds the media to this room, participant and command.
// The transport treats the envelope as opaque. Never render or execute bytes here.
export async function sealMedia(scope,commandId,vault,epoch,key,type,bytes) {
  verifyProject(scope,vault);
  file(type,bytes);
  const recordId=randomUUID();
  const ref={recordId,epoch,kind:'attachment'};
  const body=Buffer.from(JSON.stringify([context(scope,scope.participantId,commandId),
    type,Buffer.from(bytes).toString('base64')]));
  const envelope=await vault.seal(ref,body,key);
  return {recordId,epoch,envelope,digest:blobDigest(envelope)};
}
export async function openMedia(scope,row,vault,key) {
  verifyProject(scope,vault);
  check(row && blobDigest(row.envelope)===row.digest);
  const ref={recordId:row.record,epoch:row.epoch,kind:'attachment'};
  const raw=await vault.open(ref,row.envelope,key);
  const [binding,type,data]=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(raw));
  check(binding===context(scope,row.participant,row.command) && typeof data==='string');
  const bytes=Buffer.from(data,'base64');
  file(type,bytes);
  return {type,bytes};
}
