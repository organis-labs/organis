import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const verifier=fileURLToPath(new URL('../scripts/verify-affected.mjs',import.meta.url));

test('verification preserves app order, uses only verification mode and propagates either failure',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'verify-both-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  mkdirSync(join(cwd,'scripts'));
  writeFileSync(join(cwd,'scripts/build.mjs'),`
    const args=process.argv.slice(2);
    console.log(JSON.stringify(args));
    if (args.at(-1)===process.env.FAIL_APP) process.exitCode=7;
  `);
  for (const fail of ['cli','desktop','none']) {
    const result=spawnSync(process.execPath,[verifier,'["cli","desktop"]'],{
      cwd,encoding:'utf8',windowsHide:true,env:{...process.env,FAIL_APP:fail}
    });
    assert.equal(result.status,fail==='none'?0:7,result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line)),
      (fail==='cli'?['cli']:['cli','desktop']).map(app=>['--verify-only','--app',app]));
  }
});
