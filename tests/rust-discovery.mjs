// Optional integration suite. Build engine/ in release mode first.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  const node=[],rust=[];
  for (let i=0;i<5;i++) {
    const a=performance.now();
    const expected=await discoverProjects(root);
    const b=performance.now();
    const actual=await send(rpc(i,root));
    const c=performance.now();
    assert.deepEqual(actual.result,expected);
    node.push(b-a);
    rust.push(c-b);
  }
  const median = times => times.sort((a,b)=>a-b)[2].toFixed(1);
  t.diagnostic(`50,000 entries, 5 warm runs, median ms: Node ${median(node)}, Rust incl. RPC ${median(rust)}`);
  writeFileSync(join(root,'extra'),'');
  assert.equal((await compare(send,root)).truncated,true);
});
