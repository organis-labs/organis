import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {aggregateRunMemory} from '../packages/runtime/src/run-rss.mjs';

test('a run sample includes deep descendants once and rejects disconnected or changing trees',()=>{
  const parse=(stdout,ids)=>aggregateRunMemory({stdout,ids},1,2,3,'linux');
  const tree='2 1 1025\n3 2 512\n5 4 512\n4 2 1024';
  assert.deepEqual(parse(tree),{parentMiB:2,childrenMiB:2,descendants:3});
  for (const rows of [tree+'\n4 2 1',tree+'\n6 7 1',tree+'\n6 7 1\n7 6 1',
    tree.replace('2 1','2 9'),tree.replace('3 2','3 4'),tree.replace('5 4 512','5 4 0')])
    assert.throws(()=>parse(rows),/Incomplete/);
  assert.throws(()=>parse(tree,new Set([2,3,4,5,6])),/Incomplete/);
  assert.throws(()=>parse(tree,new Set([2,3,4,7])),/Incomplete/);
  assert.deepEqual(aggregateRunMemory({stdout:'2 1 1048577\r\n3 2 2097152'},1,2,3,'win32'),
    {parentMiB:2,childrenMiB:2,descendants:1});
});

test('the owning Codex runtime charges a synthetic server and its two subprocesses',
  {timeout:60000},async t=>{
    const root=await mkdtemp(join(tmpdir(),'run-memory-'));
    t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
    const preload=new URL('./fixtures/codex-run-preload.mjs',import.meta.url).href;
    const script=fileURLToPath(new URL('./fixtures/run-rss.mjs',import.meta.url));
    const {stdout}=await promisify(execFile)(process.execPath,['--import',preload,script],{
      cwd:root,timeout:50000,windowsHide:true,env:{...process.env,HOME:root,USERPROFILE:root,
        CODEX_HOME:join(root,'unused'),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'empty'),
        ORGANIS_TEST_CODEX_SCENARIO:'memory-tree'}});
    assert.equal(stdout.trim(),'measured the provider and both children');
  });
