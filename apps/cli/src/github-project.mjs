import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { githubPlanSource } from '../../../packages/runtime/src/worker-plan.mjs';
import { planWork } from '../../../packages/runtime/src/work-plan.mjs';
import { RuntimeError } from '../../../packages/runtime/src/contracts.mjs';

// Only fetch issue titles after matching project membership and the repository allowlist.
const membership = organization => `query Membership($login: String!, $number: Int!, $after: String) {
  ${organization ? 'organization' : 'user'}(login: $login) {
    login
    projectV2(number: $number) {
      id number public
      items(first: 100, after: $after) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { id content { __typename ... on Issue { id repository { nameWithOwner } } } }
      }
    }
  }
}`;
const details = (worker,hierarchy) => `query Details($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Issue {
      id number ${worker ? '' : 'title'} state stateReason repository { nameWithOwner }
      ${hierarchy ? 'parent { id repository { nameWithOwner } }' : ''}
      blockedBy(first: 50) {
        totalCount pageInfo { hasNextPage }
        nodes { id repository { nameWithOwner } }
      }
    }
  }
}`;

function check(condition) {
  if (!condition) throw new Error('Incomplete project response.');
}

async function query(document, variables, guard) {
  guard?.signal.throwIfAborted();
  check(!guard || guard.current());
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  delete env.GH_DEBUG;
  const raw = await new Promise((resolve,reject)=>{
    const child = execFile('gh', ['api', 'graphql', '--hostname', 'github.com', '--input', '-'], {
      timeout:20000, killSignal:'SIGKILL', signal:guard?.signal,
      encoding:'utf8', maxBuffer:2 * 1024 * 1024, windowsHide:true, env
    }, (error, stdout)=>error ? reject(error) : resolve(stdout));
    child.stdin.on('error',()=>{
      child.kill('SIGKILL');
      reject(new Error('Project request unavailable.'));
    });
    child.stdin.end(JSON.stringify({query:document,variables}));
  });
  guard?.signal.throwIfAborted();
  check(!guard || guard.current());
  const response = JSON.parse(raw);
  check(!response.errors && response.data);
  return response.data;
}

function completeBlockers(connection) {
  check(connection.pageInfo.hasNextPage === false && Array.isArray(connection.nodes) &&
    connection.nodes.length <= 50 && connection.nodes.length === connection.totalCount);
  return connection.nodes;
}

function repository(issue) {
  const name = issue.repository.nameWithOwner;
  check(typeof name === 'string' && name && typeof issue.id === 'string' && issue.id);
  return name.toLowerCase();
}

async function selectProject(variables, allowed, organization, guard) {
  const selected = new Map();
  // Project cards can repeat an issue, but a repeated card across pages can
  // displace a dependency. Count every card, including drafts and PRs.
  const cards = new Set();
  const cursors = new Set();
  let id, count, after;
  for (let page = 0; page < 5; page++) {
    const data = await query(membership(organization), { ...variables, after }, guard);
    const owner = organization ? data.organization : data.user;
    const project = owner.projectV2;
    check(owner.login.toLowerCase() === variables.login.toLowerCase() && project.public === false &&
      project.number === variables.number && typeof project.id === 'string' && project.id);
    const { nodes, totalCount, pageInfo } = project.items;
    check(Number.isSafeInteger(totalCount) && totalCount >= 0 && totalCount <= 500);
    if (page === 0) {
      id = project.id;
      count = totalCount;
    }
    check(id === project.id && count === totalCount && Array.isArray(nodes) &&
      nodes.length === Math.min(100, count - cards.size));
    for (const card of nodes) {
      check(typeof card.id === 'string' && card.id && !cards.has(card.id));
      cards.add(card.id);
      const { content } = card;
      if (['DraftIssue', 'PullRequest'].includes(content.__typename)) continue;
      check(content.__typename === 'Issue');
      const name = repository(content);
      if (!allowed.has(name)) continue;
      check(!selected.has(content.id) || selected.get(content.id) === name);
      selected.set(content.id, name);
      check(selected.size <= 100);
    }
    check(pageInfo.hasNextPage === (cards.size < count));
    if (!pageInfo.hasNextPage) return { id, selected };
    after = pageInfo.endCursor;
    check(typeof after === 'string' && after.length > 0 && after.length <= 4096 && !cursors.has(after));
    cursors.add(after);
  }
  throw new Error('Incomplete project response.');
}

function taskId(id, worker) {
  const key='github.com:issue:'+id;
  if (!worker) return key;
  check(id.isWellFormed());
  return 'gh-'+createHash('sha256').update(key).digest('hex');
}

async function readDetails(ids, selected, worker, hierarchy, guard) {
  const tasks = new Map();
  for (let start = 0; start < ids.length; start += 25) {
    const batch = ids.slice(start, start + 25);
    const { nodes } = await query(details(worker,hierarchy), { ids: batch }, guard);
    check(Array.isArray(nodes) && nodes.length === batch.length);
    for (const issue of nodes) {
      check(batch.includes(issue.id) && !tasks.has(issue.id) && selected.get(issue.id) === repository(issue));
      check(Number.isSafeInteger(issue.number) && issue.number > 0 && (worker || typeof issue.title === 'string') &&
        ['OPEN', 'CLOSED'].includes(issue.state) &&
        (issue.stateReason === null || typeof issue.stateReason === 'string'));
      // Retain external identifiers only for the second read comparison.
      const external=new Map();
      const relation={};
      if (hierarchy) {
        relation.parentTaskId=null;
        relation.hasExternalParent=false;
        if (issue.parent!==null) {
          const name=repository(issue.parent);
          if (selected.has(issue.parent.id)) {
            check(selected.get(issue.parent.id)===name);
            relation.parentTaskId=taskId(issue.parent.id,worker);
          } else {
            relation.hasExternalParent=true;
            external.set('parent:'+issue.parent.id,name);
          }
        }
      }
      const blockedBy = new Set();
      let hasExternalBlockers = false;
      for (const blocker of completeBlockers(issue.blockedBy)) {
        const name = repository(blocker);
        if (!selected.has(blocker.id)) {
          hasExternalBlockers=true;
          const key='blocker:'+blocker.id;
          check(!external.has(key) || external.get(key)===name);
          external.set(key,name);
        }
        else {
          check(selected.get(blocker.id) === name);
          blockedBy.add(taskId(blocker.id, worker));
        }
      }
      tasks.set(issue.id, {external, ...relation,
        taskId: taskId(issue.id, worker), repository: issue.repository.nameWithOwner, number: issue.number,
        ...(worker ? {} : {title: issue.title}), state: issue.state, stateReason: issue.stateReason,
        blockedBy: [...blockedBy], hasExternalBlockers
      });
    }
  }
  return tasks;
}

async function loadTasks(variables, allowed, organization, worker, hierarchy, guard) {
  const { id, selected } = await selectProject(variables, allowed, organization, guard);
  const ids = [...selected.keys()];
  async function confirmMembership() {
    const current = await selectProject(variables, allowed, organization, guard);
    check(current.id === id && current.selected.size === selected.size &&
      ids.every(key => current.selected.get(key) === selected.get(key)));
  }
  const tasks = await readDetails(ids, selected, worker, hierarchy, guard);
  await confirmMembership();
  // The same set of issues can have a different dependency graph or closure
  // reason. Compare the two bounded projections before exposing any titles.
  if (ids.length) {
    check(isDeepStrictEqual(tasks, await readDetails(ids, selected, worker, hierarchy, guard)));
    await confirmMembership();
  }
  const rows=[...tasks.values()].map(({external,...row})=>row);
  // Validate both graphs before printing titles or handing IDs to a controller.
  // No local assignments are supplied, so nothing can become runnable here.
  planWork({ projectId: id, tasks: rows }, new Map());
  check(new Set(rows.map(row=>row.repository.toLowerCase()+'#'+row.number)).size===rows.length);
  return { projectId: id, tasks: rows };
}

function parseSelection(args) {
  let options;
  try {
    options = parseArgs({ args, allowPositionals: true, tokens: true,
      options: { hierarchy: { type: 'boolean' }, 'worker-ids': { type: 'boolean' }, organization: { type: 'boolean' }, 'read-github': { type: 'boolean' }, json: { type: 'boolean' } } });
    const [login, number, ...repos] = options.positionals;
    const flags = options.tokens.filter(token => token.kind === 'option').map(token => token.name);
    check(options.values['read-github'] && new Set(flags).size === flags.length &&
      typeof login === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(login) &&
      /^[1-9][0-9]{0,9}$/.test(number) && Number(number) <= 2147483647 &&
      repos.length && repos.every(repo => /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(repo)));
  } catch {
    throw new RuntimeError('INVALID_ARGUMENT', 'Use organis project github <login> <number> <owner/repo>... --read-github [--organization] [--worker-ids] [--hierarchy] [--json].');
  }
  return options;
}

// A controller must explicitly opt into each read. Do not accept caller-supplied
// snapshots or pass issue text through stdout on this path.
export function githubWorkerController(db, args, config) {
  const options = parseSelection(args);
  const [login, number, ...repositories] = options.positionals;
  const allowed = new Set(repositories.map(name => name.toLowerCase()));
  const source = githubPlanSource(db, { ...config, repositories });
  const maxAgeMs=config.maxAgeMs ?? 30000;
  let pending;
  return Object.freeze({
    readPlan: source.readPlan,
    invalidate() {
      pending?.abort();
      source.invalidate();
    },
    async refresh() {
      pending?.abort();
      const controller=new AbortController();
      pending=controller;
      const timer=setTimeout(()=>controller.abort(),maxAgeMs);
      let watch;
      try {
        return await source.refresh(current=>{
          // A peer can revoke this revision while gh is waiting on the network.
          // Abort the child even when no response arrives to run the next guard.
          watch=setInterval(()=>{
            try {
              if (current()) return;
            } catch {
              // An unavailable authority cannot confirm this read.
            }
            controller.abort();
          },250);
          return loadTasks({login,number:Number(number)},allowed,
            options.values.organization===true,true,options.values.hierarchy===true,
            {current,signal:controller.signal});
        });
      } finally {
        clearInterval(watch);
        clearTimeout(timer);
        if (pending===controller) pending=undefined;
      }
    }
  });
}

export async function githubProjectCommand(args) {
  const options = parseSelection(args);
  const [login, number, ...repos] = options.positionals;
  try {
    const result = await loadTasks({ login, number: Number(number) },
      new Set(repos.map(name => name.toLowerCase())), options.values.organization === true, options.values['worker-ids'] === true, options.values.hierarchy === true);
    console.log(JSON.stringify(result, null, options.values.json ? 0 : 2));
  } catch {
    // Never forward gh stderr, authentication details, or a partial response.
    throw new RuntimeError('GITHUB_PREVIEW_UNAVAILABLE', 'No tasks displayed. Check gh access, private project visibility and preview limits.');
  }
}
