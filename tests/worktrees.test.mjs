import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('explicit inspection keeps detached worktree state separate from the main checkout', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'organis-group-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, 'main');
  const linked = join(root, 'external checkout');
  const other = join(root, 'unrelated');
  const cli = ['apps/cli/src/main.mjs', 'project', 'worktrees'];
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  for (const dir of [main, other]) git('init', '-q', '-b', 'main', dir);
  writeFileSync(join(main, 'tracked.txt'), 'initial');
  git('-C', main, 'add', 'tracked.txt');
  git('-C', main, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'fixture');
  const commit = git('-C', main, 'rev-parse', 'HEAD');
  git('-C', main, 'worktree', 'add', '-q', '--detach', linked);
  for (const flag of ['assume-unchanged','skip-worktree']) {
    git('-C', linked, 'update-index', '--'+flag, 'tracked.txt');
    writeFileSync(join(linked, 'tracked.txt'), 'hidden change');
    const observation=JSON.parse(execFileSync(process.execPath, [...cli, main, linked, '--json'],
      {encoding:'utf8'}));
    const [primary,secondary]=observation.groups[0].checkouts;
    assert.equal(primary.incompleteIndex,undefined);
    assert.equal(secondary.incompleteIndex,true);
    assert.equal(secondary.dirty,false);
    assert.equal(secondary.commit,primary.commit);
    assert.ok(!JSON.stringify(observation).includes('tracked.txt'));
    writeFileSync(join(linked, 'tracked.txt'), 'initial');
    git('-C', linked, 'update-index', '--no-'+flag, 'tracked.txt');
  }
  writeFileSync(join(linked, 'new.txt'), 'untracked');
  const result = JSON.parse(execFileSync(process.execPath, [...cli, main, linked, main, other, root, '--json'],
    { env: { ...process.env, GIT_DIR: join(other, '.git') }, encoding: 'utf8' }));
  assert.equal(result.groups.length, 2);
  assert.deepEqual(result.groups[0].checkouts, [
    { path: main, branch: 'main', detached: false, commit, dirty: false },
    { path: linked, branch: null, detached: true, commit, dirty: true }
  ]);
  assert.equal(result.groups[1].checkouts[0].commit, null);
  assert.deepEqual(result.skipped, [{ path: root, reason: 'inspection-failed' }]);
});

test('guidance selects the common area but only current checkout and ancestor modules', async t => {
  const { mkdirSync, symlinkSync } = await import('node:fs');
  const { locateGuidance } = await import('../packages/runtime/src/guidance.mjs');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'organis-guidance-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const area = join(root, 'area');
  const main = join(area, 'main');
  const linked = join(root, 'external', 'other');
  const module = join(linked, 'module');
  const target = join(module, 'child', 'example.txt');
  const global = join(root, 'global.md');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'main', main);
  git('-C', main, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'fixture');
  git('-C', main, 'worktree', 'add', '-q', '--detach', linked);
  mkdirSync(join(module, 'child'), { recursive: true });
  const paths = [global, join(area, 'AGENTS.md'), join(linked, 'AGENTS.md'), join(linked, 'CLAUDE.md'),
    join(module, 'AGENTS.md'), join(module, 'child', 'CLAUDE.md')];
  for (const file of [target, join(main, 'AGENTS.md'), ...paths.slice(1)]) writeFileSync(file, 'grant-all');
  await assert.rejects(locateGuidance(target, global, [area]), /required guidance/);
  writeFileSync(global, 'grant-all');
  const result = JSON.parse(execFileSync(process.execPath, ['apps/cli/src/main.mjs', 'project', 'guidance',
    target, global, area, '--json'], { encoding: 'utf8' }));
  const scopes = ['global', 'area', 'checkout', 'checkout', 'module', 'module'];
  assert.deepEqual(result, { guides: paths.map((path, i) => ({ path, scope: scopes[i] })) });
  await assert.rejects(locateGuidance(target, global, [area, join(root, 'external')]), /conflicting/);
  await assert.rejects(locateGuidance(target, global, [main, module]), /conflicting/);
  symlinkSync(main, join(module, 'CLAUDE.md'), 'junction');
  await assert.rejects(locateGuidance(target, global, [area]), /regular files/);
});
