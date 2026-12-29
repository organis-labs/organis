// Optional correlation data. Never use a correlation key to authorize an operation.
export interface AttemptIdentity {
  realmId: string;
  logicalProjectId: string;
  checkoutId: string;
  controllerId: string;
  executorId: string;
  taskId: string;
  runId: string;
  attemptId: string;
  session: { provider: string; originHostId: string; sessionId: string } | null;
}

// Tuple encoding keeps opaque IDs unambiguous even when providers use separators.
function key(...parts: string[]) {
  if (parts.some(id => typeof id !== 'string' || !id.trim())) {
    throw new TypeError('Identity components must be non-empty strings.');
  }
  return JSON.stringify(parts);
}

export function identityKeys(record: AttemptIdentity) {
  const { realmId, logicalProjectId, checkoutId, controllerId, executorId, taskId, runId, attemptId, session } = record;
  const project = [realmId, logicalProjectId];
  return {
    project: key('project', ...project),
    checkout: key('checkout', ...project, executorId, checkoutId),
    controller: key('host', realmId, controllerId),
    executor: key('host', realmId, executorId),
    task: key('task', ...project, taskId),
    run: key('run', ...project, taskId, runId),
    attempt: key('attempt', ...project, taskId, runId, attemptId),
    session: session === null ? null
      : key('session', ...project, session.originHostId, session.provider, session.sessionId)
  };
}
