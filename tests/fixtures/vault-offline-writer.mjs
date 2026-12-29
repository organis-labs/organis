// Only public recipients enter this process. The signing key dies with it.
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {generateKeyPair,importJWK,exportJWK} from 'jose';
import {createVault} from '../../packages/vault/src/index.mjs';
import {collector} from '../../packages/vault/src/collector.mjs';
import {collectionPolicy} from '../../packages/vault/src/collection-policy.mjs';

const {path,scope,keys} = JSON.parse(readFileSync(0,'utf8'));
const [old,current,recovery] = await Promise.all(keys.map(key=>importJWK(key,'RSA-OAEP-256')));
const writer = await generateKeyPair('EdDSA');
const base = {...scope,writer:writer.publicKey,recovery};
const vault = await createVault({...base,epoch:1,devices:[old]});
const policy = collectionPolicy({...scope,grants:{record:['read']}});
const db = new DatabaseSync(path);
const stream = randomUUID();
for (const epoch of [1,2]) {
  if (epoch === 2) await vault.rotate({...base,epoch,devices:[current]});
  const reader = collector({db,vault,policy,epoch,stream,provider:'codex',approve:()=>true,
    signingKey:writer.privateKey});
  await reader.ingest(epoch,{type:'event_msg',payload:{type:'user_message',message:'offline sample '+epoch}});
}
db.close();
process.stdout.write(JSON.stringify(await exportJWK(writer.publicKey)));
