// Desktop main process only. Accept a trusted, already authorized key set.
// No transport or recovery authority is installed by this entry point.
import {randomBytes,webcrypto} from 'node:crypto';
import {createVault} from './index.mjs';
import {collector} from './collector.mjs';
import {collectionPolicy} from './collection-policy.mjs';

export async function localCollection({db,project,deviceId,stream,provider,signingKey,current}) {
  const {realmId,logicalProjectId,syncSpace,epoch,writer,devices,recovery}=project;
  if (!syncSpace || signingKey?.type!=='private' || signingKey.extractable ||
      signingKey.algorithm?.name!=='Ed25519' || !signingKey.usages.includes('sign')) {
    throw new Error('A protected local signing key and a bound space are required.');
  }
  const vault=await createVault({realmId,logicalProjectId,syncSpace,epoch,writer,devices,recovery});
  // Check the key handle before requesting any access to the transcript.
  const challenge=randomBytes(32);
  const proof=await webcrypto.subtle.sign('Ed25519',signingKey,challenge);
  if (!await webcrypto.subtle.verify('Ed25519',writer,proof,challenge)) {
    throw new Error('The signing key does not match the current writer.');
  }
  const policy=collectionPolicy({realmId,logicalProjectId,syncSpace,deviceId,current,grants:{record:['read']}});
  return {collector,options:Object.freeze({db,vault,policy,stream,provider,epoch,signingKey})};
}
