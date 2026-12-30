// Isolated subprocess. Leave a hot rollback journal after the first item.
import {createPublicKey} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {skillPackStore} from '../../packages/runtime/src/skill-pack.mjs';

const {file,update}=JSON.parse(await Array.fromAsync(process.stdin).then(parts=>Buffer.concat(parts).toString()));
const db=new DatabaseSync(file);
const {device,signer}=db.prepare('SELECT device,signer FROM pack_profile').get();
const publicKey=createPublicKey({key:Buffer.from(signer,'base64'),format:'der',type:'spki'});
const store=skillPackStore(db,{deviceId:device,os:process.platform,tool:'codex',toolApi:2,publicKey});
const bytes=Buffer.from(update,'base64');
db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=2; PRAGMA cache_spill=1');
db.function('interrupt',()=>process.exit(77));
db.exec(`CREATE TEMP TRIGGER stop_after_first AFTER INSERT ON main.pack_items
  BEGIN
    INSERT INTO pressure VALUES(zeroblob(131072));
    SELECT interrupt();
  END`);
store.install(store.review(bytes),{approve:()=>true,reread:()=>bytes});
throw Error('Expected interrupted installation');
