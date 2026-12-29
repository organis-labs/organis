import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../apps/cli/src/main.mjs', import.meta.url));
const flags = ['example', '12', 'Example/demo', '--read-github', '--json'];
const mock = `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['api', 'graphql', '--hostname', 'github.com', '--input', '-']);
const {query, variables} = JSON.parse(fs.readFileSync(0, 'utf8'));
const mode = process.env.FIXTURE;
assert.ok(query.startsWith('query ') && !query.includes('mutation'));
const issue = (id, nameWithOwner = 'Example/demo') => ({id, repository: {nameWithOwner}});
const a = issue('a'), b = issue('b'), c = issue('private-id', 'Example/other');
const page = (nodes, more) => ({totalCount: nodes.length, nodes, pageInfo: {hasNextPage: more}});
let data;
if (query.startsWith('query Membership')) {
  assert.deepEqual(variables, {login: 'example', number: 12});
  assert.ok(!query.includes('title'));
  if (mode === 'revoked' && fs.existsSync('read')) {
    console.error('fixture-token');
    process.exit(1);
  }
  const rows = [a, a, b, c].map(node => ({content: {__typename:'Issue', ...node}}));
  rows.push({content: {__typename: 'PullRequest'}}, {content: {__typename: 'DraftIssue'}});
  if (mode === 'redacted') rows.push({content: null});
  data = {user:{login:'Example', projectV2: {id:'p', number:12, public:mode === 'public',
    items:page(rows, mode === 'truncated')}}};
} else {
  assert.ok(query.startsWith('query Details') && query.includes('blockedBy') && query.includes('stateReason'));
  assert.deepEqual(variables.ids, ['a','b']);
  if (mode === 'revoked') fs.writeFileSync('read','');
  data = {nodes: [
    {...a, state:'OPEN', stateReason:null, number:1, title:'Synthetic task', blockedBy:page([b,b,c],mode === 'partial')},
    {...b, state:'CLOSED', stateReason:mode === 'missingReason' ? undefined :
      mode === 'cancelled' ? 'NOT_PLANNED' : 'COMPLETED', number:2, title:'Other task', blockedBy:page([],false)}
  ]};
}
console.log(JSON.stringify(mode === 'errors' ? {data,errors:[{message:'fixture-token'}]} : {data}));
`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'project-preview-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'gh'), mock, { mode: 0o700 });
  return (mode, args = flags) => {
    const result = spawnSync(process.execPath, [entry, 'project', 'github', ...args], {
      cwd, encoding: 'utf8', env: { PATH: cwd, HOME: cwd, FIXTURE: mode }
    });
    if (mode !== 'revoked') assert.deepEqual(readdirSync(cwd), ['gh']);
    return result;
  };
}

const unix = { skip: process.platform === 'win32' && 'uses a temporary executable with a Node shebang' };

test('read-only project preview deduplicates tasks and dependencies without returning other repositories', unix, t => {
  const run = fixture(t);
  const result = run('ok');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /private-id|Example\/other/);
  assert.deepEqual(JSON.parse(result.stdout), {
    projectId: 'p', tasks: [
      { taskId: 'github.com:issue:a', repository: 'Example/demo', number: 1, title: 'Synthetic task',
        state: 'OPEN', stateReason: null, blockedBy: ['github.com:issue:b'], hasExternalBlockers: true },
      { taskId: 'github.com:issue:b', repository: 'Example/demo', number: 2, title: 'Other task',
        state: 'CLOSED', stateReason: 'COMPLETED', blockedBy: [], hasExternalBlockers: false }
    ]
  });
  const cancelled = run('cancelled');
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).tasks[1].stateReason, 'NOT_PLANNED');
  const denied = run('revoked');
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.doesNotMatch(denied.stderr, /fixture-token|Synthetic task/);
});

test('project preview fails closed on public, incomplete, redacted or partial GraphQL responses', unix, t => {
  const run = fixture(t);
  for (const mode of ['public', 'partial', 'redacted', 'truncated', 'errors', 'missingReason']) {
    const result = run(mode);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).code, 'GITHUB_PREVIEW_UNAVAILABLE');
    assert.doesNotMatch(result.stderr, /fixture-token/);
  }
});

test('project preview requires an explicit network opt-in, project number and exact repositories', unix, t => {
  const run = fixture(t);
  for (const args of [flags.slice(0, 3), ['example', '12', '--read-github'],
    ['example', '12', 'example/*', '--read-github'], [...flags, '--state-dir', 'cache']]) {
    assert.equal(run('ok', args).status, 2);
  }
});
