import { previewTask } from '../../../packages/runtime/src/handoff.mjs';
import { locateGuidance } from '../../../packages/runtime/src/guidance.mjs';
import { groupWorktrees } from '../../../packages/runtime/src/worktrees.mjs';
import { parseArgs } from 'node:util';
import { RuntimeError } from '../../../packages/runtime/src/contracts.mjs';
import { discoverProjects, ProjectRegistry } from '../../../packages/runtime/src/projects.mjs';

export async function projectCommand([command, ...args]) {
  if (command === 'github') {
    const { githubProjectCommand } = await import('./github-project.mjs');
    return githubProjectCommand(args);
  }
  const signatures = { 'new-project': 2, 'link-checkout': 3, 'unlink-checkout': 2, history: 1,
    'new-task': 2, 'link-task': 4, task: 1, discover: 1, list: 0, add: 1, show: 1, remove: 1, 'set-path': 2, 'remove-path': 2 };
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
  const registry = new ProjectRegistry(values['state-dir']);
  try {
    const actions = {
      'new-project': () => registry.bindCheckout(first, second),
      'link-checkout': () => registry.bindCheckout(first, second, third),
      'unlink-checkout': () => registry.unlinkCheckout(first, second),
      history: () => registry.taskPreview(first),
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
