import { RuntimeError } from './contracts.mjs';

// A read-only comparison. Never export a provider session, file path, prompt,
// credential, patch or evidence body as part of a handoff decision.
export function resumePreview(history, taskId, targetHostId, provider) {
  if (!history?.tasks.some(t=>t.taskId===taskId) ||
      !['codex','claude'].includes(provider) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(targetHostId)) {
    throw new RuntimeError('INVALID_ARGUMENT','Select a linked task, target host UUID and provider.');
  }
  const {hostId,checkoutId}=history.binding;
  const local=hostId===targetHostId;
  const memory=history.memory.find(row=>row.taskId===taskId);
  const runs=history.runs.filter(row=>row.taskId===taskId);
  const last=runs[0];
  const original=local && last?.checkoutId===checkoutId &&
    last.session?.originHostId===hostId && last.session.provider===provider;
  const blockers=[];
  if (!local) blockers.push('compare-target-checkout','review-transfer-bundle');
  if (!['same-commit','same-changes'].includes(memory?.comparison)) blockers.push('reconcile-code-and-patch');
  if (memory?.latest.verification?.result!=='pass') blockers.push('verify-changes');
  if (memory?.execution?.latest.ownershipRetained ||
      runs.some(row=>!['completed','failed','cancelled','interrupted'].includes(row.state))) {
    blockers.push('reconcile-ownership');
  }
  // Recent history is bounded and cannot establish absence of other writers.
  blockers.push('check-unsent-records','confirm-current-permissions','acquire-exclusive-claim');
  return {taskId,provider,route:original?'original-session':'new-session',
    comparison:memory?.comparison ?? 'unknown',blockers,writeAllowed:false};
}
