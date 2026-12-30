import { RuntimeError } from './contracts.mjs';

function requirePlan(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT', 'Incomplete or inconsistent work plan.');
}

const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value.trim() === value && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);

// The caller resolves aliases and establishes a single workspace boundary.
// These are logical paths only. Reject ambiguous forms even on case-sensitive hosts.
// Device names can refer to the same Windows device across unrelated directories.
const deviceName = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;
function pathKey(path) {
  requirePlan(typeof path === 'string' && path.length <= 4096 && path.isWellFormed());
  const parts = path.split('/');
  requirePlan(parts.every(part => id(part) && !/[\\:*?"<>|]/.test(part) && !part.endsWith('.') && !deviceName.test(part)));
  // Decompose first so dotted I and Greek accents compare consistently.
  // Lowercase before expansion so both forms of sharp S map to SS.
  // Keep this key private to conflict checks, never rewrite approved paths.
  return path.normalize('NFD').toLowerCase().toUpperCase().normalize('NFC');
}

function access(spec) {
  const { reads, writes, stage } = spec;
  requirePlan(['plan', 'execute', 'review'].includes(stage));
  requirePlan([reads, writes].every(list => Array.isArray(list) && list.length <= 256));
  requirePlan(stage === 'execute' || !writes.length);
  return { reads: Array.from(reads, pathKey), writes: Array.from(writes, pathKey) };
}

function overlaps(left, right) {
  return left.some(a => right.some(b => a === b || a.startsWith(b + '/') || b.startsWith(a + '/')));
}

function conflict(a, b) {
  return overlaps(a.writes, b.writes) || overlaps(a.writes, b.reads) || overlaps(a.reads, b.writes);
}

// GitHub has one hierarchy parent per visible issue. This graph is
// independent of the execution DAG (a parent may wait for its child).
export function issueHierarchy(tasks) {
  const parents=new Map();
  for (const {taskId,parentTaskId,hasExternalParent} of tasks) {
    requirePlan(id(taskId) && !parents.has(taskId) && typeof hasExternalParent==='boolean' &&
      (parentTaskId===null || (id(parentTaskId) && !hasExternalParent)));
    parents.set(taskId,parentTaskId);
  }
  const checked=new Set();
  for (const task of parents.keys()) {
    const chain=new Set();
    let key=task;
    while (key!==null && !checked.has(key)) {
      requirePlan(parents.has(key) && !chain.has(key));
      chain.add(key);
      key=parents.get(key);
    }
    for (const item of chain) checked.add(item);
  }
  return parents;
}

// Input is a complete taskGraph.list() or githubProjectCommand preview, plus
// separate trusted local state and file scopes. Titles and issue bodies are never
// instructions. This function does not dispatch jobs, reserve files or grant rights.
export function planWork(snapshot,specs,options,consumed) {
  return evaluatePlan(snapshot,specs,options,consumed).view;
}

// Process ownership comes from live handles, not from the plan's cached
// running state. A cancelled or already closed row can still own a process.
export function planStopTargets(snapshot,options) {
  return evaluatePlan(snapshot,new Map(),options).targets;
}

function evaluatePlan(snapshot, specs, { slots = 1, maxRetries = 0, stopped = false, stoppedRoots = [] } = {}, consumed = new Set()) {
  requirePlan(Array.isArray(snapshot?.tasks) && specs instanceof Map &&
    Number.isSafeInteger(slots) && slots > 0 && Number.isSafeInteger(maxRetries) &&
    maxRetries >= 0 && typeof stopped === 'boolean');
  const remote = Object.hasOwn(snapshot, 'projectId');
  requirePlan(remote ? id(snapshot.projectId) && !Object.hasOwn(snapshot, 'edges') : Array.isArray(snapshot.edges));
  const nodes = new Map();
  for (const task of snapshot.tasks) {
    requirePlan(id(task?.taskId) && !nodes.has(task.taskId));
    if (remote) {
      requirePlan(['OPEN', 'CLOSED'].includes(task.state) && typeof task.hasExternalBlockers === 'boolean' &&
        Array.isArray(task.blockedBy));
    } else requirePlan(!Object.hasOwn(task, 'blockedBy') && !Object.hasOwn(task, 'hasExternalBlockers'));
    const spec = specs.get(task.taskId);
    const row = { taskId: task.taskId, stage: spec?.stage ?? null };
    const node = { row, task, parents: new Set(), children: new Set() };
    nodes.set(task.taskId, node);
    const closed = remote && task.state === 'CLOSED';
    // Only explicit completion satisfies a prerequisite. Older snapshots
    // and unknown reasons remain unresolved, even with a cached local result.
    const closure = task.stateReason === 'COMPLETED' ? 'done'
      : ['NOT_PLANNED', 'DUPLICATE'].includes(task.stateReason) ? 'cancelled' : 'unassigned';
    if (!spec) {
      row.state = closed ? closure : 'unassigned';
      continue;
    }
    const { state, attempts } = spec;
    requirePlan(['pending', 'running', 'done', 'failed', 'cancelled'].includes(state) &&
      Number.isSafeInteger(attempts) && attempts >= 0 && (state !== 'failed' || attempts > 0));
    requirePlan(!closed || state === 'done' || (state === 'cancelled' && closure === 'cancelled'));
    node.scope = access(spec);
    if (closed) {
      row.state = closure;
      continue;
    }
    // A local result has no revision binding to a reopened GitHub issue.
    // Preserve it, but do not release successors or implicitly retry the work.
    if (remote && task.stateReason === 'REOPENED' && state === 'done') {
      row.state = 'unassigned';
      continue;
    }
    row.state = state === 'failed' && attempts <= maxRetries ? 'pending' : state;
    if (row.state === 'pending' && attempts > maxRetries) row.state = 'failed';
  }
  for (const key of specs.keys()) requirePlan(nodes.has(key));

  const hierarchical=remote && snapshot.tasks.some(task=>
    Object.hasOwn(task,'parentTaskId') || Object.hasOwn(task,'hasExternalParent'));
  if (hierarchical) {
    for (const [key,parent] of issueHierarchy(snapshot.tasks)) {
      const {row,task}=nodes.get(key);
      row.parentTaskId=parent;
      row.hasExternalParent=task.hasExternalParent;
      row.childTaskIds=[];
    }
    for (const {row} of nodes.values()) {
      if (row.parentTaskId!==null) nodes.get(row.parentTaskId).row.childTaskIds.push(row.taskId);
    }
  }

  function connect(from, to, kind) {
    requirePlan(nodes.has(from) && nodes.has(to) && from !== to &&
      ['predecessor', 'parent', 'derived'].includes(kind));
    // Hierarchy and provenance do not imply an execution dependency.
    if (kind !== 'predecessor') {
      const field=kind==='parent'?'parentTaskIds':'derivedFrom';
      const row=nodes.get(to).row;
      const refs=row[field] ??= [];
      if (!refs.includes(from)) refs.push(from);
      return;
    }
    nodes.get(to).parents.add(from);
    nodes.get(from).children.add(to);
  }
  if (remote) {
    for (const task of snapshot.tasks) for (const parent of task.blockedBy) connect(parent, task.taskId, 'predecessor');
  } else {
    for (const { from, to, kind } of snapshot.edges) connect(from, to, kind);
  }

  // Only an explicit stop traverses hierarchy. Origins and dependencies
  // retain their own scheduling rules, even across a completed parent.
  requirePlan(Array.isArray(stoppedRoots) && stoppedRoots.length<=nodes.size);
  const paused=new Set(stoppedRoots);
  requirePlan(paused.size===stoppedRoots.length);
  for (const key of paused) requirePlan(nodes.has(key));
  if (paused.size || (!remote && snapshot.edges.some(edge=>edge.kind==='parent'))) {
    const children=new Map();
    for (const {row} of nodes.values()) {
      const parents=hierarchical ? (row.parentTaskId===null ? [] : [row.parentTaskId]) : row.parentTaskIds ?? [];
      for (const parent of parents) {
        if (!children.has(parent)) children.set(parent,[]);
        children.get(parent).push(row.taskId);
      }
    }
    // Imported local plans can have shared children. Check their parent DAG
    // separately from prerequisites, even before a stop has been requested.
    // GitHub's single-parent chains were validated by issueHierarchy above.
    if (!remote) {
      const remaining=new Map(), roots=[];
      for (const {row} of nodes.values()) {
        const count=row.parentTaskIds?.length ?? 0;
        if (count) remaining.set(row.taskId,count);
        else roots.push(row.taskId);
      }
      for (const parent of roots) {
        for (const child of children.get(parent) ?? []) {
          const count=remaining.get(child)-1;
          remaining.set(child,count);
          if (!count) roots.push(child);
        }
      }
      requirePlan(roots.length===nodes.size);
    }
    // Set iteration also visits new descendants and deduplicates shared children.
    for (const key of paused) for (const child of children.get(key) ?? []) paused.add(child);
  }

  const order = [], active = [];
  for (const node of nodes.values()) {
    node.remaining = node.parents.size;
    if (!node.remaining) order.push(node);
    if (node.row.state === 'running') {
      requirePlan(!active.some(other => conflict(node.scope, other.scope)));
      if (stopped || paused.has(node.row.taskId)) node.row.stopRequested=true;
      active.push(node);
    }
  }
  for (const node of order) {
    for (const child of node.children) {
      const next = nodes.get(child);
      if (--next.remaining === 0) order.push(next);
    }
  }
  if (order.length !== nodes.size) throw new RuntimeError('INVALID_ARGUMENT', 'Cyclic work dependencies.');

  const ready = [];
  for (const { row, task, parents, scope } of order) {
    // A completed issue can still have a reopened or cancelled predecessor.
    // Propagate current blockers through it without scheduling it again.
    const recheck = row.state === 'done';
    if (row.state !== 'pending' && !recheck) continue;
    const dependencies = Array.from(parents, key => nodes.get(key).row);
    const failure = dependencies.find(dep => ['failed', 'cancelled', 'blocked'].includes(dep.state));
    const waiting = dependencies.find(dep => dep.state !== 'done');
    const busy = !recheck && active.find(other => conflict(scope, other.scope));
    if ((stopped || paused.has(row.taskId)) && !recheck) row.state = 'stopped';
    else if (failure) Object.assign(row, { state: 'blocked', by: failure.taskId });
    else if (task.hasExternalBlockers) row.state = 'external';
    else if (waiting) Object.assign(row, { state: 'waiting', by: waiting.taskId });
    else if (recheck) continue;
    else if (consumed.has(row.taskId)) row.state = 'replayed';
    else if (busy) Object.assign(row, { state: 'conflict', by: busy.row.taskId });
    else if (active.length >= slots) row.state = 'capacity';
    else {
      row.state = 'ready';
      ready.push(row.taskId);
      active.push({ row, scope });
    }
  }
  return {view:{ready,tasks:order.map(node=>node.row)},
    targets:stopped ? new Set(nodes.keys()) : paused};
}
