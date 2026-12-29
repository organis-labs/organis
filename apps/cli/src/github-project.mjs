import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { RuntimeError } from '../../../packages/runtime/src/contracts.mjs';

// Only fetch issue titles after matching project membership and the repository allowlist.
const membership = `query Membership($login: String!, $number: Int!) {
  user(login: $login) {
    login
    projectV2(number: $number) {
      id number public
      items(first: 100) {
        totalCount pageInfo { hasNextPage }
        nodes { content { __typename ... on Issue { id repository { nameWithOwner } } } }
      }
    }
  }
}`;
const details = `query Details($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Issue {
      id number title state stateReason repository { nameWithOwner }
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

function query(document, variables) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  delete env.GH_DEBUG;
  const raw = execFileSync('gh', ['api', 'graphql', '--hostname', 'github.com', '--input', '-'], {
    input: JSON.stringify({ query: document, variables }), stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 20000, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, windowsHide: true, env
  });
  const response = JSON.parse(raw);
  check(!response.errors && response.data);
  return response.data;
}

function complete(connection) {
  check(connection.pageInfo.hasNextPage === false && Array.isArray(connection.nodes) &&
    connection.nodes.length === connection.totalCount);
  return connection.nodes;
}

function repository(issue) {
  const name = issue.repository.nameWithOwner;
  check(typeof name === 'string' && name && typeof issue.id === 'string' && issue.id);
  return name.toLowerCase();
}

function selectProject(variables, allowed) {
  const { user } = query(membership, variables);
  const project = user.projectV2;
  check(user.login.toLowerCase() === variables.login.toLowerCase() && project.public === false &&
    project.number === variables.number && typeof project.id === 'string' && project.id);
  const selected = new Map();
  for (const { content } of complete(project.items)) {
    if (['DraftIssue', 'PullRequest'].includes(content.__typename)) continue;
    check(content.__typename === 'Issue');
    const name = repository(content);
    if (!allowed.has(name)) continue;
    check(!selected.has(content.id) || selected.get(content.id) === name);
    selected.set(content.id, name);
  }
  return { id: project.id, selected };
}

const taskId = id => 'github.com:issue:' + id;

function loadTasks(variables, allowed) {
  const { id, selected } = selectProject(variables, allowed);
  const ids = [...selected.keys()];
  const tasks = new Map();
  for (let start = 0; start < ids.length; start += 25) {
    const batch = ids.slice(start, start + 25);
    const { nodes } = query(details, { ids: batch });
    check(Array.isArray(nodes) && nodes.length === batch.length);
    for (const issue of nodes) {
      check(batch.includes(issue.id) && !tasks.has(issue.id) && selected.get(issue.id) === repository(issue));
      check(Number.isSafeInteger(issue.number) && issue.number > 0 && typeof issue.title === 'string' &&
        ['OPEN', 'CLOSED'].includes(issue.state) &&
        (issue.stateReason === null || typeof issue.stateReason === 'string'));
      const blockedBy = new Set();
      let hasExternalBlockers = false;
      for (const blocker of complete(issue.blockedBy)) {
        const name = repository(blocker);
        if (!selected.has(blocker.id)) hasExternalBlockers = true;
        else {
          check(selected.get(blocker.id) === name);
          blockedBy.add(taskId(blocker.id));
        }
      }
      tasks.set(issue.id, {
        taskId: taskId(issue.id), repository: issue.repository.nameWithOwner, number: issue.number,
        title: issue.title, state: issue.state, stateReason: issue.stateReason,
        blockedBy: [...blockedBy], hasExternalBlockers
      });
    }
  }
  // Discard the entire preview if project access or selected membership changed during the read.
  const current = selectProject(variables, allowed);
  check(current.id === id && current.selected.size === selected.size &&
    ids.every(key => current.selected.get(key) === selected.get(key)));
  return { projectId: id, tasks: [...tasks.values()] };
}

export function githubProjectCommand(args) {
  let options;
  try {
    options = parseArgs({ args, allowPositionals: true, tokens: true,
      options: { 'read-github': { type: 'boolean' }, json: { type: 'boolean' } } });
    const [login, number, ...repos] = options.positionals;
    const flags = options.tokens.filter(token => token.kind === 'option').map(token => token.name);
    check(options.values['read-github'] && new Set(flags).size === flags.length &&
      typeof login === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(login) &&
      /^[1-9][0-9]{0,9}$/.test(number) && Number(number) <= 2147483647 &&
      repos.length && repos.every(repo => /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(repo)));
  } catch {
    throw new RuntimeError('INVALID_ARGUMENT', 'Use organis project github <login> <number> <owner/repo>... --read-github [--json].');
  }
  const [login, number, ...repos] = options.positionals;
  try {
    const result = loadTasks({ login, number: Number(number) }, new Set(repos.map(name => name.toLowerCase())));
    console.log(JSON.stringify(result, null, options.values.json ? 0 : 2));
  } catch {
    // Never forward gh stderr, authentication details, or a partial response.
    throw new RuntimeError('GITHUB_PREVIEW_UNAVAILABLE', 'No tasks displayed. Check gh access, private project visibility and preview limits.');
  }
}
