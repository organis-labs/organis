import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from './contracts.mjs';
import { checkoutRoots } from './worktrees.mjs';

const invalid = message => new RuntimeError('INVALID_ARGUMENT', message);

function nearest(directory, areas) {
  while (!areas.has(directory)) {
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  return directory;
}

export async function locateGuidance(target, globalFile, roots) {
  if (!roots.length || ![target, globalFile, ...roots].every(value => path.isAbsolute(value))) {
    throw invalid('Choose absolute target, global guide and area paths.');
  }
  const resolved = await realpath(target);
  const directory = (await stat(resolved)).isDirectory() ? resolved : path.dirname(resolved);
  const areas = new Set(await Promise.all(roots.map(root => realpath(root))));
  let git;
  try {
    git = await checkoutRoots(directory);
  } catch {
    throw invalid('Cannot resolve the selected Git checkout.');
  }
  const { checkout, commonDir } = git;
  const area = nearest(path.dirname(commonDir), areas);
  const local = nearest(checkout, areas);
  const relative = path.relative(checkout, directory);
  if (!area || (local && local !== area) || nearest(directory, areas) !== local ||
      path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw invalid('No matching area or conflicting guidance boundaries.');
  }

  const guides = [];
  const seen = new Set();
  async function add(scope, file) {
    let metadata;
    try {
      metadata = await lstat(file);
    } catch (error) {
      if (error.code === 'ENOENT' && scope === 'module') return;
      throw invalid('Cannot access a required guidance file.');
    }
    if (!metadata.isFile()) throw invalid('Guides must be regular files, not links.');
    const canonical = await realpath(file);
    if (seen.has(canonical)) return;
    seen.add(canonical);
    guides.push({ scope, path: canonical });
  }

  await add('global', globalFile);
  await add('area', path.join(area, 'AGENTS.md'));
  await add('checkout', path.join(checkout, 'AGENTS.md'));
  await add('checkout', path.join(checkout, 'CLAUDE.md'));
  let folder = checkout;
  for (const name of relative.split(path.sep).filter(Boolean)) {
    folder = path.join(folder, name);
    await add('module', path.join(folder, 'AGENTS.md'));
    await add('module', path.join(folder, 'CLAUDE.md'));
  }
  return { guides };
}
