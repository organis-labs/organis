import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readHandoff } from '../packages/runtime/src/handoff.mjs';

function temporary(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'organis-task-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test('manual notes preserve legacy fields and journal text without executing them', async t => {
  const root = temporary(t);
  assert.equal((await readHandoff(root)).state, 'missing');
  const context = join(root, '.ai-context');
  mkdirSync(context);
  const file = join(context, 'current.md');
  const text = '# State\r\n## Current Goal\r\n- Save books\r\n## Status\r\n- Waiting\r\n- Build pending';
  writeFileSync(file, text);
  writeFileSync(join(context, 'journal.md'), '# Journal\n- $(do-not-run)');
  const { current, journal } = await readHandoff(root);
  assert.equal(current.state, 'legacy');
  assert.equal(current.goal, 'Save books');
  assert.equal(current.status, 'Waiting\nBuild pending');
  assert.equal(current.taskId, null);
  assert.equal(journal.tail, '# Journal\n- $(do-not-run)');
  assert.equal(readFileSync(file, 'utf8'), text);
});

test('damaged, oversized and linked notes are flagged and left untouched', async t => {
  const root = temporary(t);
  const context = join(root, '.ai-context');
  mkdirSync(context);
  const file = join(context, 'current.md');
  const truncated = '<!-- local-handoff-v1 -->\n## Current Goal\n- incomplete\n## Status\n- ok';
  writeFileSync(file, truncated);
  assert.equal((await readHandoff(root)).current.state, 'invalid');
  assert.equal(readFileSync(file, 'utf8'), truncated);
  writeFileSync(file, Buffer.from([255]));
  assert.equal((await readHandoff(root)).current.state, 'invalid');
  writeFileSync(file, 'x'.repeat(256 * 1024 + 1));
  symlinkSync(root, join(context, 'journal.md'), 'junction');
  const preview = await readHandoff(root);
  assert.equal(preview.current.state, 'oversize');
  assert.equal(preview.journal.state, 'unsafe');
});

test('offline task CLI selects one worktree and flags changes even at the same HEAD', t => {
  const root = temporary(t);
  const main = join(root, 'main');
  const linked = join(root, 'external');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q', '-b', 'main', main);
  writeFileSync(join(main, '.gitignore'), '.ai-context/\n');
  git('-C', main, 'add', '.gitignore');
  git('-C', main, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'fixture');
  git('-C', main, 'worktree', 'add', '-q', '--detach', linked);
  const head = git('-C', main, 'rev-parse', 'HEAD');
  const preview = dir => JSON.parse(execFileSync(process.execPath, [
    'apps/cli/src/main.mjs', 'project', 'task', dir, '--json'
  ], { encoding: 'utf8' }));
  function note(dir, task, commit, changes = 'clean') {
    mkdirSync(join(dir, '.ai-context'), { recursive: true });
    writeFileSync(join(dir, '.ai-context', 'current.md'), `<!-- local-handoff-v1 -->
# Current Task
## Current Goal
- Read
## Status
- Waiting
## Context
- Task: ${task}
- Commit: ${commit}
- Changes: ${changes}
## Verification
- Build (pass)
## Next Actions
- Review
`);
  }
  note(main, 'A', head);
  note(linked, 'B', 'c'.repeat(40));
  const first = preview(main);
  assert.equal(first.comparison, 'same-commit');
  assert.equal(first.handoff.current.verification, 'Build (pass)');
  assert.equal(first.handoff.current.next, 'Review');
  assert.equal(first.handoff.current.taskId, 'A');
  assert.equal(preview(linked).handoff.current.taskId, 'B');
  assert.equal(preview(linked).comparison, 'different-commit');
  note(linked, 'B', head, 'sha256:' + 'a'.repeat(64));
  assert.equal(preview(linked).comparison, 'transfer-required');
  writeFileSync(join(main, 'untracked.txt'), 'test');
  assert.equal(preview(main).comparison, 'transfer-required');
});

test('linked handoff files cannot expose a second name for an outside file', async t => {
  const { linkSync } = await import('node:fs');
  const root = temporary(t);
  const context = join(root, '.ai-context');
  mkdirSync(context);
  writeFileSync(join(root, 'outside'), 'synthetic');
  linkSync(join(root, 'outside'), join(context, 'journal.md'));
  assert.deepEqual((await readHandoff(root)).journal, { state: 'unsafe' });
});

test('replacing the context directory with a junction cannot expose an outside journal', async t => {
  const { default: fs } = await import('node:fs/promises');
  const { renameSync } = await import('node:fs');
  const root = temporary(t);
  const context = join(root, '.ai-context');
  const outside = join(root, 'outside');
  mkdirSync(context);
  mkdirSync(outside);
  writeFileSync(join(outside, 'journal.md'), 'synthetic');
  const { lstat, open } = fs;
  let swapped = false;
  let reads = 0;
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    const entry = await lstat(file, ...args);
    if (file === context && !swapped) {
      swapped = true;
      renameSync(context, join(root, 'saved'));
      symlinkSync(outside, context, 'junction');
    }
    return entry;
  });
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    t.mock.method(handle, 'read', () => { reads++; throw new Error('outside read'); });
    return handle;
  });
  const result = await readHandoff(root);
  assert.equal(swapped, true);
  assert.equal(reads, 0);
  assert.deepEqual(result.journal, { state: 'unsafe' });
});

test('opening a replaced regular file cannot expose its contents', async t => {
  const { default: fs } = await import('node:fs/promises');
  const { renameSync } = await import('node:fs');
  const root = temporary(t);
  const context = join(root, '.ai-context');
  mkdirSync(context);
  const journal = join(context, 'journal.md');
  writeFileSync(journal, 'original');
  const { open } = fs;
  let swapped = false;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === journal) {
      renameSync(file, join(context, 'saved'));
      writeFileSync(journal, 'replaced');
      swapped = true;
    }
    return open(file, ...args);
  });
  assert.deepEqual((await readHandoff(root)).journal, { state: 'unsafe' });
  assert.equal(swapped, true);
});

test('a FIFO swapped in during open never waits for a writer', { skip: process.platform === 'win32' }, t => {
  // Bound the child lifetime even if a regression blocks a libuv worker.
  const root = temporary(t);
  const context = join(root, '.ai-context');
  mkdirSync(context);
  writeFileSync(join(context, 'current.md'), 'original');
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { execFileSync } from 'node:child_process';
    import assert from 'node:assert/strict';
    import { readHandoff } from './packages/runtime/src/handoff.mjs';
    const {open} = fs;
    let swapped = false;
    fs.open = async (file, ...args) => {
      await fs.unlink(file);
      execFileSync('mkfifo', [file]);
      swapped = true;
      return open(file, ...args);
    };
    assert.deepEqual((await readHandoff(process.argv[1])).current, {state: 'unsafe'});
    assert.equal(swapped, true);
  `, root], { timeout: 10000, killSignal: 'SIGKILL' });
});
