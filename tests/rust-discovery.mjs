// Optional integration suite. Build engine/ in release mode first.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverProjects } from '../packages/runtime/src/projects.mjs';

const binary = fileURLToPath(new URL('../engine/target/release/organis-discovery', import.meta.url));
const mkdir = path => mkdirSync(path, {recursive:true});
const rpc = (id, input) => ({jsonrpc:'2.0', id, method:'discoverProjects', params:{input}});
function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'organis-rust-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const root = join(base, 'tree');
  mkdir(root);
  return {base, root};
}

function start(t, root) {
  const child = spawn(binary, [root], {stdio:['pipe','pipe','inherit']});
  const exit = once(child, 'exit');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  t.after(async () => {
    child.stdin.end();
    assert.deepEqual(await exit, [0,null]);
  });
  return async (...messages) => {
    child.stdin.write(messages.map(m => typeof m === 'string' ? m : JSON.stringify(m)).join('\n')+'\n');
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.jsonrpc, '2.0');
    return reply;
  };
}

async function compare(send, input) {
  const expected = await discoverProjects(input);
  assert.deepEqual(await send(rpc('scan', input)), {jsonrpc:'2.0', id:'scan', result:expected});
  return expected;
}

test('matches Node for markers, exclusions, links, depth, errors and repeated scans', async t => {
  const {base,root} = fixture(t);
  const outside = join(base,'tree-other');
  for (const dir of [outside, root, ...['node_modules','.hg','.svn','.venv','hidden','blocked','Zulu','alpha','한글'].map(n => join(root,n))]) {
    mkdir(join(dir,'.git'));
  }
  mkdir(join(root,'.git','internal','.git'));
  const deep = join(root,...Array(8).fill('d'));
  mkdir(join(deep,'too-deep','.git'));
  writeFileSync(join(deep,'.git'),'gitdir: ../../outside');
  symlinkSync(outside,join(root,'alias'));
  symlinkSync(root,join(root,'loop'));
  symlinkSync(outside,join(root,'hidden','.git-link'));
  symlinkSync(join(base,'missing'),join(root,'broken'));
  mkdir(join(root,'linked'));
  symlinkSync(outside,join(root,'linked','.git'));
  mkdir(join(root,'fifo'));
  execFileSync('mkfifo',[join(root,'fifo','.git')]);
  const alias = join(base,'alias');
  symlinkSync(root,alias);
  const send = start(t, alias);
  chmodSync(join(root,'blocked'),0);
  try {
    const result = await compare(send,alias);
    if (process.getuid() !== 0) assert.ok(result.skipped.some(s => s.reason==='EACCES'));
  } finally { chmodSync(join(root,'blocked'),0o700); }
  await compare(send,root);
  renameSync(root,join(base,'moved'));
  mkdir(join(root,'.git'));
  assert.equal((await send(rpc(1,root))).error.code,-32602);
});

test('rejects unapproved inputs and recovers from protocol errors', async t => {
  const {base,root} = fixture(t);
  const send = start(t,root);
  const file = join(base,'file');
  writeFileSync(file,'');
  for (const input of ['.',file,join(root,'missing'),null,root+'\0']) {
    await assert.rejects(discoverProjects(input),{code:'INVALID_ARGUMENT'});
    assert.equal((await send(rpc(2,input))).error.message,'INVALID_ARGUMENT');
  }
  mkdir(join(base,'tree-other','.git'));
  for (const input of [base,join(base,'tree-other'),join(root,'..')]) {
    assert.equal((await send(rpc(3,input))).error.code,-32602);
  }
  assert.equal((await send('{')).error.code,-32700);
  assert.equal((await send('x'.repeat(70000))).error.code,-32600);
  assert.equal((await send({...rpc(4,root),method:'other'})).error.code,-32601);
  await compare(send,root);
});

test('global entry budget, cancellation and warm release timings', async t => {
  const {root} = fixture(t);
  for (let i=0;i<500;i++) {
    const dir = join(root,String(i));
    mkdir(join(dir,'.git'));
    for (let j=0;j<98;j++) writeFileSync(join(dir,String(j)),'');
  }
  const send = start(t,root);
  assert.equal((await compare(send,root)).truncated,false);
  const cancel = {jsonrpc:'2.0',method:'$/cancelRequest',params:{id:42}};
  const cancelled = await send(rpc(42,root),cancel);
  assert.equal(cancelled.id,42);
  assert.equal(cancelled.error.code,-32800);
  assert.ok(!('result' in cancelled));
  const warm = await checkedRefresh(send,root);
  assert.equal(warm.stats.reread,501);
  const node=[],buffered=[],batched=[],rust=[],incremental=[],unchanged=[];
  const open = fsPromises.opendir;
  const largerBuffer = directory => open(directory,{bufferSize:256});
  for (let i=0;i<5;i++) {
    const marker = join(root,String(i),'.git');
    rmSync(marker,{recursive:true});
    writeFileSync(marker,'gitdir: elsewhere');
    const a=performance.now();
    const expected=await discoverProjects(root);
    const b=performance.now();
    // Test-only Node tuning, using the same discovery implementation.
    const mock=t.mock.method(fsPromises,'opendir',largerBuffer);
    const startBuffered=performance.now();
    const tuned=await discoverProjects(root);
    const endBuffered=performance.now();
    mock.mock.restore();
    // A whole directory may exceed the scan budget. Use this variant only
    // for the bounded synthetic fixture, never on arbitrary user trees.
    const batch=t.mock.method(fsPromises,'opendir',directory =>
      fsPromises.readdir(directory,{withFileTypes:true}));
    const startBatch=performance.now();
    const arrayPreview=await discoverProjects(root);
    const endBatch=performance.now();
    batch.mock.restore();
    const startRust=performance.now();
    const actual=await send(rpc(i,root));
    const c=performance.now();
    const update=await send(refresh(root));
    const d=performance.now();
    const stable=await send(refresh(root));
    const e=performance.now();
    assert.deepEqual(tuned,expected);
    assert.deepEqual(arrayPreview,expected);
    assert.deepEqual(actual.result,expected);
    assert.deepEqual(update.result.preview,expected);
    assert.deepEqual(stable.result.preview,expected);
    assert.equal(update.result.changed,true);
    assert.equal(stable.result.changed,false);
    assert.deepEqual(update.result.stats,{reread:1,reused:500});
    assert.deepEqual(stable.result.stats,{reread:0,reused:501});
    incremental.push(d-c);
    unchanged.push(e-d);
    node.push(b-a);
    batched.push(endBatch-startBatch);
    buffered.push(endBuffered-startBuffered);
    rust.push(c-startRust);
  }
  const median = times => times.sort((a,b)=>a-b)[2].toFixed(1);
  t.diagnostic(`50,000 entries, 5 warm runs, median ms: Node ${median(node)}, Node bufferSize=256 ${median(buffered)}, Node readdir ${median(batched)}, Rust incl. RPC ${median(rust)}, incremental ${median(incremental)}, unchanged ${median(unchanged)}`);
  const extra=join(root,'0','extra');
  writeFileSync(extra,'');
  assert.equal((await checkedRefresh(send,root)).preview.truncated,true);
  rmSync(extra);
  const reset=await checkedRefresh(send,root);
  assert.equal(reset.preview.truncated,false);
  assert.equal(reset.stats.reused,0);
});

function refresh(input, waitMs = 0) {
  return {jsonrpc:'2.0', id:'refresh', method:'refreshProjects', params:{input,waitMs}};
}

async function checkedRefresh(send, root) {
  const {result,error} = await send(refresh(root));
  assert.equal(error,undefined);
  const expected = await compare(send,root);
  assert.deepEqual(result.preview,expected);
  return result;
}

test('incremental preview tracks nested edits, moves, permissions and link swaps', async t => {
  const {base,root} = fixture(t);
  const dir = join(root,'a','b');
  const moved = join(root,'moved');
  const outside = join(base,'outside');
  mkdir(dir);
  mkdir(join(outside,'.git'));
  const send = start(t,root);
  const check = () => checkedRefresh(send,root);
  assert.equal((await check()).changed,true);
  assert.equal((await check()).changed,false);
  mkdir(join(dir,'.git'));
  assert.equal((await check()).stats.reread,1);
  mkdir(join(dir,'.git','ignored'));
  assert.equal((await check()).changed,false);
  mkdir(join(dir,'node_modules','.git'));
  await check();
  mkdir(join(dir,...Array(7).fill('d'),'.git'));
  await check();
  renameSync(dir,moved);
  await check();
  chmodSync(moved,0);
  try { await check(); } finally { chmodSync(moved,0o700); }
  await check();
  rmSync(moved,{recursive:true});
  symlinkSync(outside,moved);
  assert.equal((await check()).preview.candidates.length,0);
  rmSync(moved);
  mkdir(moved);
  symlinkSync(outside,join(moved,'.git'));
  await check();
  rmSync(join(moved,'.git'));
  writeFileSync(join(moved,'.git'),'');
  await check();
  rmSync(moved,{recursive:true});
  await check();
  renameSync(root,join(base,'old'));
  mkdir(root);
  assert.equal((await send(refresh(root))).error.code,-32602);
});

test('bounded watch detects a live edit, times out, cancels and resumes', async t => {
  const {root} = fixture(t);
  const send = start(t,root);
  await checkedRefresh(send,root);
  const pending = send(refresh(root,3000));
  await new Promise(resolve => setTimeout(resolve,250));
  mkdir(join(root,'new','.git'));
  const update = (await pending).result;
  assert.equal(update.changed,true);
  assert.deepEqual(update.preview,await discoverProjects(root));
  assert.equal((await send(refresh(root,30))).result.changed,false);
  assert.equal((await send(refresh(root,30001))).error.code,-32602);
  const cancel = {jsonrpc:'2.0',method:'$/cancelRequest',params:{id:'refresh'}};
  assert.equal((await send(refresh(root,3000),cancel)).error.code,-32800);
  assert.equal((await checkedRefresh(send,root)).changed,false);
});
