import { previewTask } from '../../../packages/runtime/src/handoff.mjs';
import { locateGuidance } from '../../../packages/runtime/src/guidance.mjs';
import { groupWorktrees } from '../../../packages/runtime/src/worktrees.mjs';
import { parseArgs } from 'node:util';
import { RuntimeError } from '../../../packages/runtime/src/contracts.mjs';
import { discoverProjects, ProjectRegistry } from '../../../packages/runtime/src/projects.mjs';

async function handoffInput(label = "Handoff", raw = false) {
  if (process.stdin.isTTY) throw new RuntimeError('INVALID_ARGUMENT', 'Pipe one JSON event on stdin.');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > (raw ? 65538 : 65536)) throw new RuntimeError('INVALID_ARGUMENT', label + ' exceeds 64 KiB.');
    chunks.push(chunk);
  }
  try {
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:raw}).decode(Buffer.concat(chunks));
    return raw ? text.replace(/\r?\n$/, '') : JSON.parse(text);
  }
  catch { throw new RuntimeError('INVALID_ARGUMENT', 'Invalid ' + label.toLowerCase() + ' JSON.'); }
}

export async function projectCommand([command, ...args]) {
  if (command === 'github') {
    const { githubProjectCommand } = await import('./github-project.mjs');
    return githubProjectCommand(args);
  }
  const signatures = { 'new-project': 2, 'link-checkout': 3, 'unlink-checkout': 2, history: 1, plan: 0, 'resume-preview': 4,
    'review-transfer': 6, 'compare-transfer': 1,
    devices: 1, 'register-device': 4, 'rename-device': 3, 'retire-device': 2,
    'reregister-device': 2, 'pair-device': 2, 'record-memory': 2, memory: 2, evidence: 3, 'new-task': 2, 'derive-task': 1, 'link-task': 4, task: 1, discover: 1, list: 0, add: 1, show: 1, remove: 1, 'set-path': 2, 'remove-path': 2 };
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      'state-dir': { type: 'string' }, json: { type: 'boolean' },
      ...(command === 'set-path' ? { access: { type: 'string' } } : {})
    }, tokens: true });
  } catch (error) {
    throw new RuntimeError('INVALID_ARGUMENT', error.message);
  }
  const { values, positionals: [first, second, third, fourth], tokens } = parsed;
  const options = tokens.filter(token => token.kind === 'option').map(token => token.name);
  const wrongCount = command === 'worktrees' ? !parsed.positionals.length
    : command === 'guidance' ? parsed.positionals.length < 3
    : parsed.positionals.length !== signatures[command];
  if (wrongCount || new Set(options).size !== options.length || values['state-dir'] === '') {
    throw new RuntimeError('INVALID_ARGUMENT', 'Use organis project --help for commands and required arguments.');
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
    ['guidance', () => locateGuidance(first, second, parsed.positionals.slice(2))]
  ]);
  if (previews.has(command)) {
    console.log(JSON.stringify(await previews.get(command)(), null, values.json ? 0 : 2));
    return;
  }
  // Avoid keeping a checkout snapshot alive while waiting for pipe input.
  const incoming = command === 'compare-transfer' ? await handoffInput('Transfer',true) : null;
  const registry = new ProjectRegistry(values['state-dir']);
  try {
    if (command === 'review-transfer' || command === 'compare-transfer') {
      const { reviewTransfer, compareTransfer } = await import('../../../packages/runtime/src/resume-transfer.mjs');
      const preview = await registry.taskPreview(first);
      try {
        if (command === 'compare-transfer') {
          console.log(JSON.stringify(compareTransfer(incoming,preview),null,values.json ? 0 : 2));
        } else {
          const { randomUUID } = await import('node:crypto');
          const bytes=reviewTransfer(preview.history,{taskId:second,target:third,checkout:fourth,
            generation:/^[1-9][0-9]*$/.test(parsed.positionals[5]) ? Number(parsed.positionals[5]) : null,
            provider:parsed.positionals[4],command:randomUUID(),expires:Date.now()+300000});
          console.log(bytes);
        }
      } catch (error) {
        throw new RuntimeError('INVALID_ARGUMENT',error.message);
      }
      return;
    }
    const actions = {
      'new-project': () => registry.bindCheckout(first, second),
      'link-checkout': () => registry.bindCheckout(first, second, third),
      'unlink-checkout': () => registry.unlinkCheckout(first, second),
      history: () => registry.taskPreview(first),
      'resume-preview': async () => {
        const { resumePreview } = await import('../../../packages/runtime/src/resume-preview.mjs');
        return resumePreview((await registry.taskPreview(first)).history,second,third,fourth);
      },
      devices: () => registry.realmDevices(first),
      'register-device': () => registry.realmDevices(first,'register',[second,third,fourth]),
      'rename-device': () => registry.realmDevices(first,'rename',[second,third]),
      'pair-device': () => registry.realmDevices(first,'pair',[second]),
      'retire-device': () => registry.realmDevices(first,'retire',[second]),
      'reregister-device': () => registry.realmDevices(first,'reregister',[second]),
      'record-memory': async () => registry.projectTasks(first, 'record', [second, await handoffInput()]),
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
