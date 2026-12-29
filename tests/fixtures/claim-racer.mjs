import {DatabaseSync} from 'node:sqlite';
import {localClaims} from '../../packages/runtime/src/local-claim.mjs';

const db=new DatabaseSync(process.argv[2],{timeout:5000});
const claims=localClaims(db,{target:'fixture',controller:'a',generation:1,now:()=>10,permitted:()=>true});
process.once('message',job=>{
  try { process.send(claims.claim(job)); }
  finally { db.close(); process.disconnect(); }
});
process.send('ready');
