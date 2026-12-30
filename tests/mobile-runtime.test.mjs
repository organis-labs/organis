import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';

for (const scenario of ['complete','steer-complete','steer-mismatch','wait','approval','unconfirmed','revoked']) {
  test('room launch authorization and outcome: '+scenario,{timeout:30000},()=>{
    const root=mkdtempSync(join(tmpdir(),'room-runtime-'));
    const preload=new URL('./fixtures/codex-run-preload.mjs',import.meta.url).href;
    try {
      execFileSync(process.execPath,['--import',preload,'tests/fixtures/mobile-runtime.mjs'],{
        cwd:fileURLToPath(new URL('../',import.meta.url)),
        env:{...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:join(root,'unused'),
          ORGANIS_TEST_CODEX_SCENARIO:scenario,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'unused')},
        timeout:25000,windowsHide:true
      });
    } finally {rmSync(root,{recursive:true,force:true});}
  });
}

test('reviewed details reject unsafe path labels, unbounded selections and symbolic revisions',async()=>{
  const {selection}=await import('../packages/runtime/src/mobile-details.mjs');
  const range={base:'1'.repeat(40),head:'2'.repeat(40),paths:['src/ok.swift']};
  assert.deepEqual(selection({children:[],range}),{children:[],range});
  for (const path of ['/absolute','../outside','C:/temp','a\\b','.Git/config','a//b','file\n','x\u202ey']) {
    assert.throws(()=>selection({children:[],range:{...range,paths:[path]}}));
  }
  for (const change of [{base:'HEAD'},{head:range.base},{paths:Array.from({length:101},(_,i)=>String(i))}]) {
    assert.throws(()=>selection({children:[],range:{...range,...change}}));
  }
});
