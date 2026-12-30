// Independent process in a temporary checkout. Only synthetic local tickets.
import {DatabaseSync} from 'node:sqlite';
import {writeFileSync} from 'node:fs';
import {transferAuthority} from '../../packages/runtime/src/resume-transfer.mjs';

const db=new DatabaseSync(process.argv[2],{timeout:5000});
process.once('message',({binding,controller,bytes,live})=>{
  const receiver=transferAuthority(db,{binding,controller,generation:1,
    inspect:()=>live,approved:input=>input===bytes,localRehearsal:true,
    resolveDirectory:()=>'1:42',verifyExit:()=>false,now:()=>10,elapsed:()=>0}).receive(bytes);
  process.once('message',()=>{
    let result;
    try { result=receiver.start(); }
    catch (error) {
      if (!/UNIQUE constraint failed: local_claim\.task/.test(error.message)) throw error;
      db.close();
      process.disconnect();
      return;
    }
    if (!result.acquired) throw new Error('Unexpected replay');
    receiver.launch(result.attempt,grant=>{
      writeFileSync('started.json',JSON.stringify({attempt:grant.attempt,provider:grant.provider}),{flag:'wx'});
      return {pid:process.pid};
    });
    db.close();
    // Drop the response but keep this writer alive until the test closes stdin.
    process.stdin.resume();
    process.disconnect();
  });
  process.send('ready');
});
