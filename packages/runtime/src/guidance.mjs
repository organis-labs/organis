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

export async function locateGuidance(target, globalFile, roots, diagnose = false) {
  if (!roots.length || ![target, globalFile, ...roots].every(value => path.isAbsolute(value))) {
    throw invalid('Choose absolute target, global guide and area paths.');
  }
  const resolved = await realpath(target);
  const directory = (await stat(resolved)).isDirectory() ? resolved : path.dirname(resolved);
  const areas = new Set();
  for (const root of roots) {
    let problem;
    try {
      const area = await realpath(root);
      if ((await stat(area)).isDirectory()) areas.add(area);
      else problem = 'area-not-directory';
    } catch (error) {
      problem = error.code === 'ENOENT' ? 'area-missing' : 'area-inaccessible';
    }
    if (problem) {
      if (diagnose) return { complete: false, problem, guides: [], layers: [] };
      throw invalid('Cannot resolve a selected guidance area directory.');
    }
  }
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
    if (diagnose) return { complete: false, problem: area ? 'area-conflict' : 'area-missing', guides: [], layers: [] };
    throw invalid('No matching area or conflicting guidance boundaries.');
  }

  const guides = [];
  const seen = new Map();
  const layers = [];
  async function add(scope, file) {
    const mark = (status, extra = {}) => layers.push({ scope, path: file, status, ...extra });
    let metadata;
    try {
      metadata = await lstat(file);
    } catch (error) {
      if (error.code === 'ENOENT' && scope === 'module') return mark('optional-absent');
      if (diagnose) return mark(error.code === 'ENOENT' ? 'missing' : 'inaccessible');
      throw invalid('Cannot access a required guidance file.');
    }
    if (!metadata.isFile() || metadata.nlink !== 1) {
      if (diagnose) return mark('unsafe');
      throw invalid('Guides must be regular files with a single link.');
    }
    let canonical;
    try {
      canonical = await realpath(file);
    } catch {
      if (diagnose) return mark('inaccessible');
      throw invalid('Cannot resolve a guidance file.');
    }
    if (seen.has(canonical)) {
      if (diagnose) return mark('duplicate-path', { firstScope: seen.get(canonical) });
      throw invalid('Two guidance scopes refer to the same file.');
    }
    seen.set(canonical, scope);
    mark('present');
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
  if (diagnose) {
    const complete = layers.every(layer => ['present', 'optional-absent'].includes(layer.status));
    return { complete, guides: complete ? guides : [], layers };
  }
  return { guides };
}

// Local checkout layer only. No global paths or guide contents are inferred.
export async function folderGuides(root,folder,version) {
  const refused=()=>invalid('Choose a real folder inside this checkout using / between names.');
  if (typeof folder!=='string' || !folder.isWellFormed() || folder.length>1024) throw refused();
  const parts=folder==='.'?[]:folder.split('/');
  if (parts.length>32 || parts.some(part=>!part || part!==part.trim() || part.endsWith('.') ||
      /[\\:\x00-\x1f\x7f<>?"*|]/.test(part) || /^\.git$/i.test(part) ||
      /^(con|prn|aux|nul|lpt[1-9]|com[1-9])(\.|$)/i.test(part))) throw refused();
  const optional=async file=>{
    try { return await lstat(file,{bigint:true}); }
    catch (error) { if (error.code==='ENOENT') return null; throw error; }
  };
  try {
    if ((await checkoutRoots(root)).checkout!==root) throw refused();
    const tree=[];
    for (let depth=0;depth<=parts.length;depth++) {
      const names=parts.slice(0,depth);
      const directory=path.join(root,...names);
      const dir=await lstat(directory,{bigint:true});
      if (!dir.isDirectory() || await realpath(directory)!==directory ||
          (depth && await optional(path.join(directory,'.git')))) throw refused();
      // Directory timestamps also change for unrelated siblings. Bind only
      // the identity of each ancestor and metadata of the named files.
      version?.update(JSON.stringify([names,String(dir.dev),String(dir.ino)]));
      const guides=[];
      for (const name of ['AGENTS.md','CLAUDE.md']) {
        const info=await optional(path.join(directory,name));
        if (!info) continue;
        if (!info.isFile() || info.nlink!==1n) throw refused();
        version?.update(JSON.stringify([name,...[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].map(String)]));
        guides.push(name);
      }
      tree.push({folder:names.join('/')||'.',guides});
    }
    return tree;
  } catch { throw refused(); }
}
