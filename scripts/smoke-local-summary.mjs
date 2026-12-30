// Manual macOS fixture. No project files, network endpoints or CLI login state.
import {shuffledSamples,scoreHoldout,compareHoldout} from './summary-holdout.mjs';
import {samples} from './summary-samples.mjs';
import {spawnSync} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {localSummary} from '../packages/runtime/src/local-summary.mjs';

const executable=process.argv[2];
if (process.platform!=='darwin' || !executable || !isAbsolute(executable)) {
  throw new Error('Supply the absolute path to the reviewed macOS fixture executable.');
}
const grant={tool:'local-ai',stage:'review',reads:['fixture'],writes:[],digest:'a'.repeat(64)};
const holdout=process.argv[3]==='--holdout', paired=process.argv[3]==='--paired';
if (process.argv.length!==(holdout || paired?4:3)) throw Error('Expected an executable and optional --holdout or --paired.');
const rows=[];
for (const text of (holdout || paired?shuffledSamples:samples)) {
  for (const style of (paired?['structured','brief']:holdout?['structured']:['brief','structured'])) {
    const expected=JSON.stringify({excerpts:[text],style});
    const result=await localSummary(grant,[{source:'fixture',text}],{
      style,signal:new AbortController().signal,
      approve:({scope,bytes})=>scope===grant.digest && bytes===expected,
      infer:input=>{
        const proc=spawnSync(executable,[],{input,encoding:'utf8',timeout:45000,
          maxBuffer:65536,cwd:tmpdir(),env:{LANG:'en_US.UTF-8'}});
        if (proc.status!==0) throw new Error('Local inference unavailable.');
        return JSON.parse(proc.stdout);
      }
    });
    rows.push({style,...result});
  }
}
console.log(JSON.stringify(paired?compareHoldout(rows):holdout?scoreHoldout(rows):rows));
