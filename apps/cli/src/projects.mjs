import { realpathSync, statSync } from 'node:fs';
import { sep } from 'node:path';
import { withGuidance } from '../../../packages/runtime/src/resume-preview.mjs';
import { previewTask } from '../../../packages/runtime/src/handoff.mjs';
import { locateGuidance } from '../../../packages/runtime/src/guidance.mjs';
import { groupWorktrees } from '../../../packages/runtime/src/worktrees.mjs';
import { parseArgs } from 'node:util';
import { RuntimeError } from '../../../packages/runtime/src/contracts.mjs';
import { discoverProjects, ProjectRegistry } from '../../../packages/runtime/src/projects.mjs';

async function handoffInput(label = "Handoff", {raw = false, reviewMatrix = false, patchComparison = false} = {}) {
  if (process.stdin.isTTY) throw new RuntimeError('INVALID_ARGUMENT', 'Pipe one JSON event on stdin.');
  // A compact wrapper can double the reviewed bytes through escaping.
  // Reserve 64 KiB for the paths and 1 KiB for the outer JSON framing.
  const kib = reviewMatrix ? 4096 : patchComparison ? 193 : 64;
  const limit = kib * 1024 + (raw ? 2 : 0);
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) {
      const unit = reviewMatrix ? '4 MiB' : kib + ' KiB';
      throw new RuntimeError('INVALID_ARGUMENT', label + ' exceeds ' + unit + '.');
    }
    chunks.push(chunk);
  }
  try {
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:raw}).decode(Buffer.concat(chunks));
    return raw ? text.replace(/\r?\n$/, '') : JSON.parse(text);
  }
  catch { throw new RuntimeError('INVALID_ARGUMENT', 'Invalid ' + label.toLowerCase() + ' JSON.'); }
}

// Resolve only within the explicitly selected checkout. Never fall back to
// the root or search other registrations when the working directory moves.
function currentFolder(workspace) {
  try {
    const cwd = realpathSync.native('.');
    // path.win32.relative folds case even for case-sensitive directories.
    const prefix = workspace.endsWith(sep) ? workspace : workspace + sep;
    const info = statSync('.', { bigint: true });
    if (info.isDirectory() && info.ino !== 0n && (cwd === workspace || cwd.startsWith(prefix))) {
      const folder = cwd === workspace ? '.' : cwd.slice(prefix.length).split(sep).join('/');
      return { folder, dev: info.dev, ino: info.ino };
    }
  } catch { /* Do not expose host paths in CLI errors. */ }
  throw new RuntimeError('INVALID_ARGUMENT', 'Run --here inside the selected checkout.');
}

async function currentBrief(registry, id, read) {
  const target = await registry.codexTarget(id);
  const before = currentFolder(target.workspace);
  const result = await read(before.folder);
  const latest = await registry.codexTarget(id);
  const after = currentFolder(latest.workspace);
  if (target.workspace !== latest.workspace || target.fileId !== latest.fileId ||
      before.folder !== after.folder || before.dev !== after.dev || before.ino !== after.ino) {
    throw new RuntimeError('INVALID_ARGUMENT', 'Working directory changed. Refresh folder history.');
  }
  return result;
}

export async function projectCommand([command, ...args]) {
  if (command === 'github') {
    const { githubProjectCommand } = await import('./github-project.mjs');
    return githubProjectCommand(args);
  }
  const signatures = { 'new-project': 2, 'link-checkout': 3, 'unlink-checkout': 2, history: 1, sessions: 1, brief: 2, 'compare-summaries': 0, 'compare-models': 0, plan: 0, 'resume-preview': 4, recall: 2,
    'patch-digest': 1, 'review-transfer': 6, 'compare-transfer': 1,
    devices: 1, 'register-device': 4, 'rename-device': 3, 'retire-device': 2,
    'reregister-device': 2, 'pair-device': 2, 'record-memory': 2, memory: 2, lineage: 2, evidence: 3, 'new-task': 2, 'derive-task': 1, 'link-task': 4, task: 1, discover: 1, list: 0, add: 1, show: 1, remove: 1, 'set-path': 2, 'remove-path': 2 };
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      'state-dir': { type: 'string' }, json: { type: 'boolean' },
      ...(['rename-device','pair-device','retire-device','reregister-device'].includes(command)
        ? {generation:{type:'string'}} : {}),
      ...(command === 'brief' ? {here:{type:'boolean'},review:{type:'boolean'},open:{type:'boolean'}} : {}),
      ...(command === 'guidance' ? {diagnose:{type:'boolean'}} : {}),
      ...(['review-transfer','compare-transfer','resume-preview'].includes(command) ? {'selected-patch':{type:'boolean'}} : {}),
      ...(command === 'review-transfer' ? {'return-to-event':{type:'string'},'include-unresolved':{type:'boolean'}} : {}),
      ...(command === 'set-path' ? { access: { type: 'string' } } : {})
    }, tokens: true });
  } catch (error) {
    throw new RuntimeError('INVALID_ARGUMENT', error.message);
  }
  const { values, positionals: [first, second, third, fourth], tokens } = parsed;
  const options = tokens.filter(token => token.kind === 'option').map(token => token.name);
  const wrongCount = command === 'worktrees' ? !parsed.positionals.length
    : command === 'guidance' ? parsed.positionals.length < 3
    : command === 'brief' && values.here ? parsed.positionals.length !== 1
    : parsed.positionals.length !== signatures[command];
  if (wrongCount || new Set(options).size !== options.length || values['state-dir'] === '') {
    throw new RuntimeError('INVALID_ARGUMENT', 'Use organis project --help for commands and required arguments.');
  }
  const generation=values.generation===undefined ? 1 : Number(values.generation);
  if (!Number.isSafeInteger(generation) || generation<1 ||
      (values.generation!==undefined && String(generation)!==values.generation)) {
    throw new RuntimeError('INVALID_ARGUMENT','Use the positive generation shown by project devices.');
  }
  if (command === 'compare-models') {
    if (values['state-dir']) throw new RuntimeError('INVALID_ARGUMENT','Model comparison reads stdin only.');
    const {modelReport}=await import('./model-report.mjs');
    console.log(modelReport(await handoffInput('Model comparison'),values.json));
    return;
  }
  if (command === 'compare-summaries') {
    const {compareSummaries}=await import('../../../packages/runtime/src/local-summary.mjs');
    const report=compareSummaries(await handoffInput('Summary comparison', {reviewMatrix:true}));
    console.log(JSON.stringify(report,null,values.json ? 0 : 2));
    return;
  }
  if (command === 'plan') {
    const { planWork } = await import('../../../packages/runtime/src/work-plan.mjs');
    const input = await handoffInput('Plan');
    if (!Array.isArray(input?.specs) || !input.specs.every(row => row && typeof row.taskId === 'string') ||
        new Set(input.specs.map(row=>row.taskId)).size !== input.specs.length ||
        (input.options !== undefined && (!input.options || typeof input.options !== 'object' || Array.isArray(input.options)))) {
      throw new RuntimeError('INVALID_ARGUMENT','Expected one plan specification per task.');
    }
    const result = planWork(input.snapshot,new Map(input.specs.map(row=>[row.taskId,row])),input.options);
    console.log(JSON.stringify(result,null,values.json ? 0 : 2));
    return;
  }
  const previews = new Map([
    ['task', () => previewTask(first)],
    ['discover', () => discoverProjects(first)],
    ['worktrees', () => groupWorktrees(parsed.positionals)],
    ['guidance', () => locateGuidance(first, second, parsed.positionals.slice(2), values.diagnose)]
  ]);
  if (previews.has(command)) {
    console.log(JSON.stringify(await previews.get(command)(), null, values.json ? 0 : 2));
    return;
  }
  // Avoid keeping a checkout snapshot alive while waiting for pipe input.
  let patchPaths, incoming;
  if (command==='patch-digest' || values['selected-patch']) {
    const compare=command==='compare-transfer';
    const selection=await handoffInput('Patch selection', {patchComparison:compare});
    if (!Array.isArray(selection?.paths) || !selection.paths.length ||
        Object.keys(selection).length!==(compare?2:1) ||
        (compare && typeof selection.document!=='string')) {
      throw new RuntimeError('INVALID_ARGUMENT','Supply selected paths and, for comparison only, the exact review string.');
    }
    if (compare && (Buffer.byteLength(selection.document)>65536 ||
        !selection.paths.every(path=>typeof path==='string') ||
        Buffer.byteLength(JSON.stringify({paths:selection.paths}))>65536)) {
      throw new RuntimeError('INVALID_ARGUMENT','Review document and path selection must each fit 64 KiB.');
    }
    patchPaths=selection.paths;
    incoming=selection.document;
  } else if (command==='compare-transfer') incoming=await handoffInput('Transfer', {raw:true});
  let selectedHandoff;
  if (command==='brief' && values.open) {
    if (values.review) throw new RuntimeError('INVALID_ARGUMENT','Choose either --review or --open.');
    selectedHandoff=await handoffInput('Folder selection');
    if (Object.keys(selectedHandoff ?? {}).length!==4 ||
        !['folder','stamp','taskId','eventId'].every(key=>typeof selectedHandoff?.[key]==='string'))
      throw new RuntimeError('INVALID_ARGUMENT','Select one folder, stamp, taskId and eventId from --review.');
  }
  const search=command==='sessions' ? await handoffInput('Session search') : null;
  const recall=command==='recall' ? await handoffInput('Recall') : null;
  const registry = new ProjectRegistry(values['state-dir']);
  try {
    if (['review-transfer','compare-transfer','resume-preview','patch-digest'].includes(command)) {
      const preview = await registry.taskPreview(first,{
        patchPaths,resumeTaskId:command==='resume-preview' ? second : undefined
      }).catch(error=>{
        if (!patchPaths) throw error;
        throw new RuntimeError('INVALID_ARGUMENT','Verify the selected paths and local checkout.');
      });
      if (patchPaths && !preview.checkout.changes?.startsWith('sha256:')) {
        throw new RuntimeError('INVALID_ARGUMENT','Expected local changes matching the selected paths.');
      }
      if (command==='patch-digest') {
        if (!preview.history) throw new RuntimeError('INVALID_ARGUMENT','Link the selected checkout first.');
        const {commit,changes}=preview.checkout;
        console.log(JSON.stringify({commit,changes},null,values.json ? 0 : 2));
        return;
      }
      if (command==='resume-preview') {
        const {resumePreview}=await import('../../../packages/runtime/src/resume-preview.mjs');
        console.log(JSON.stringify(withGuidance(resumePreview(preview.history,second,third,fourth,preview.checkout)),null,values.json ? 0 : 2));
        return;
      }
      const { reviewTransfer, compareTransfer } = await import('../../../packages/runtime/src/resume-transfer.mjs');
      try {
        if (command === 'compare-transfer') {
          console.log(JSON.stringify(withGuidance(compareTransfer(incoming,preview),{transfer:true}),null,values.json ? 0 : 2));
        } else {
          const { randomUUID } = await import('node:crypto');
          const bytes=reviewTransfer(preview.history,{includeUnresolved:values['include-unresolved'],taskId:second,target:third,checkout:fourth,
            generation:/^[1-9][0-9]*$/.test(parsed.positionals[5]) ? Number(parsed.positionals[5]) : null,
            provider:parsed.positionals[4],returnToEvent:values['return-to-event'],command:randomUUID(),expires:Date.now()+300000});
          console.log(bytes);
        }
      } catch (error) {
        throw new RuntimeError('INVALID_ARGUMENT',error.message);
      }
      return;
    }
    if (command==='recall') {
      const {recallProject}=await import('./project-recall.mjs');
      console.log(JSON.stringify(await recallProject(registry,first,second,recall)));
      return;
    }
    const actions = {
      'new-project': () => registry.bindCheckout(first, second),
      'link-checkout': () => registry.bindCheckout(first, second, third),
      'unlink-checkout': () => registry.unlinkCheckout(first, second),
      sessions: () => registry.projectTasks(first,'sessions',[search]),
      history: () => registry.taskPreview(first),
      brief: () => {
        const read = folder => values.review || values.open
          ? registry.reviewFolder(first,folder,selectedHandoff) : registry.folderBrief(first,folder);
        return values.here ? currentBrief(registry, first, read) : read(second);
      },
      devices: () => registry.realmDevices(first),
      'register-device': () => registry.realmDevices(first,'register',[second,third,fourth]),
      'rename-device': () => registry.realmDevices(first,'rename',[second,third,generation]),
      'pair-device': () => registry.realmDevices(first,'pair',[second,generation]),
      'retire-device': () => registry.realmDevices(first,'retire',[second,generation]),
      'reregister-device': () => registry.realmDevices(first,'reregister',[second,generation]),
      'record-memory': async () => registry.projectTasks(first, 'record', [second, await handoffInput()]),
      lineage: () => registry.projectTasks(first, 'lineage', [second]),
      memory: () => registry.projectTasks(first, 'summary', [second]),
      evidence: () => registry.projectTasks(first, 'evidence', [second,third]),
      'derive-task': async () => registry.projectTasks(first,'derive',[await handoffInput('Task origin')]),
      'new-task': () => registry.projectTasks(first, 'create', [second]),
      'link-task': () => registry.projectTasks(first, 'link', [second, third, fourth]),
      list: async () => ({ projects: await registry.list() }),
      add: async () => ({ project: await registry.addProject(first) }),
      show: () => registry.preview(first),
      remove: () => { registry.removeProject(first); return { removed: first }; },
      'set-path': async () => ({ path: await registry.setPath(first, second, values.access) }),
      'remove-path': () => { registry.removePath(first, second); return { removed: second }; }
    };
    console.log(JSON.stringify(await actions[command](), null, values.json ? 0 : 2));
  } finally {
    registry.close();
  }
}


// Only static text is suitable here. The incoming document and its notes
// are untrusted, including when the destination checkout matches.
