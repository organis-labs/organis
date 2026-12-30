import { execFile } from 'node:child_process';
import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { RuntimeError } from './contracts.mjs';

const execute = promisify(execFile);

async function git(cwd, ...args) {
  // A parent process (including a Git hook) may select a different worktree.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const { stdout } = await execute('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args
  ], {
    cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
    timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true
  });
  return stdout;
}

export async function checkoutRoots(directory) {
  const roots = await git(directory, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir');
  const [top, common, end, ...extra] = roots.split(/\r?\n/);
  if (extra.length || end !== '' || !common || !top) throw new Error();
  return { checkout: await realpath(top), commonDir: await realpath(common) };
}

async function inspect(directory) {
  const marker = await lstat(path.join(directory, '.git'));
  if (!marker.isDirectory() && !marker.isFile()) throw new Error();
  const { checkout, commonDir } = await checkoutRoots(directory);
  if (checkout !== directory) throw new Error();
  const status = await git(directory, 'status', '--porcelain=v2', '--branch', '-z', '--ignore-submodules=all');
  const records = status.split('\0').filter(Boolean);
  const oid = records.find(line => line.startsWith('# branch.oid '))?.slice(13);
  const head = records.find(line => line.startsWith('# branch.head '))?.slice(14);
  if (!oid || !head || head === '(unknown)') throw new Error();
  const detached = head === '(detached)';
  return { commonDir, checkout: {
    path: directory, branch: detached ? null : head, detached,
    commit: oid === '(initial)' ? null : oid,
    dirty: records.some(line => !line.startsWith('# '))
  } };
}

// Explicit, trusted inputs only. Never run Git on the output of discovery by default.
export async function groupWorktrees(directories) {
  if (!directories.length || directories.some(d => !path.isAbsolute(d))) {
    throw new RuntimeError('INVALID_ARGUMENT', 'Specify absolute paths to trusted checkout roots.');
  }
  const groups = new Map();
  const seen = new Set();
  const skipped = [];
  for (const input of directories) {
    try {
      const directory = await realpath(input);
      if (seen.has(directory)) continue;
      seen.add(directory);
      const { commonDir, checkout } = await inspect(directory);
      if (!groups.has(commonDir)) groups.set(commonDir, { commonDir, checkouts: [] });
      groups.get(commonDir).checkouts.push(checkout);
    } catch (error) {
      skipped.push({ path: input, reason: error.code === 'ENOENT' && error.syscall === 'spawn git'
        ? 'git-unavailable' : 'inspection-failed' });
    }
  }
  return { groups: [...groups.values()], skipped };
}
