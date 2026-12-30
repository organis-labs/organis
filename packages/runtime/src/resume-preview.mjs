import { RuntimeError } from './contracts.mjs';

export function verificationBlockers(memory,provider) {
  const blockers=[];
  if (memory?.latest && memory.recordedHere!==true) blockers.push('verify-in-checkout');
  const note=memory?.latest;
  if (note?.status==='reassigned' && ['codex','claude'].includes(note.assignee) &&
      note.assignee!==provider) blockers.push('verify-assignee');
  return blockers;
}

// A task can move between checkouts. A checkout can also host other tasks.
// Inspect both axes, including retained owners outside the recent run list.
export function hasHandoffOwner(history,taskId,memory) {
  const {checkoutId}=history.binding;
  return history.unresolvedOwnership?.checkout || history.unresolvedOwnership?.tasks?.includes(taskId) ||
    memory?.execution?.latest?.ownershipRetained || history.runs.some(row=>
      (row.taskId===taskId || row.checkoutId===checkoutId) &&
      !['completed','failed','cancelled','interrupted'].includes(row.state));
}

// A read-only comparison. Never export a provider session, file path, prompt,
// credential, patch or evidence body as part of a handoff decision.
export function resumePreview(history, taskId, targetHostId, provider, checkout) {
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
  const sameOrigin=local && last?.checkoutId===checkoutId &&
    last.session?.originHostId===hostId && last.session.provider===provider;
  const original=sameOrigin && last.session.resumable===true &&
    typeof last.session.sessionId==='string' && last.session.sessionId.trim().length>0;
  const blockers=[];
  const unresolved=memory?.latest?.unresolved;
  const unresolvedCount=Array.isArray(unresolved) ? unresolved.length : 0;
  if (unresolvedCount) blockers.push('review-unresolved');
  blockers.push(...verificationBlockers(memory,provider));
  if (!local) blockers.push('compare-target-checkout','review-transfer-bundle');
  const matches=['same-commit','same-changes'].includes(memory?.comparison);
  if (!matches) blockers.push('reconcile-code-and-patch');
  if (memory?.latest.verification?.result!=='pass') blockers.push('verify-changes');
  if (hasHandoffOwner(history,taskId,memory)) {
    blockers.push('reconcile-ownership');
  }
  // Recent history is bounded and cannot establish absence of other writers.
  blockers.push('check-unsent-records','confirm-current-permissions','acquire-exclusive-claim');
  const saved=memory?.latest?.verification?.result;
  const recordedCheck=['pass','fail','not-run'].includes(saved) ? saved : 'unknown';
  const codeIssue=matches ? undefined : comparisonIssue(memory,checkout);
  return {taskId,provider,recordedCheck,...(codeIssue?{codeIssue}:{}),...(unresolvedCount?{unresolvedCount}:{}),route:original?'original-session':'new-session',
    ...(sameOrigin && !original ? {routeReason:'session-reuse-unavailable'} : {}),
    comparison:memory?.comparison ?? 'unknown',blockers,writeAllowed:false};
}

// Explain only the local observation. Never infer that the destination matches.
export function comparisonIssue(memory,checkout) {
  if (!memory?.latest) return 'missing-record';
  if (!checkout) return;
  if (checkout.incompleteIndex) return 'incomplete-index';
  if (!checkout.commit) return 'missing-head';
  if (memory.comparison==='different-commit') return 'different-commit';
  if (memory.comparison!=='transfer-required') return;
  if (!checkout.dirty) return 'missing-patch';
  if (memory.latest.changes==='clean') return 'local-edits';
  return checkout.changes ? 'different-patch' : 'unchecked-patch';
}

const codeGuidance = {
  'missing-record':'Record a verified handoff for this task before continuing.',
  'incomplete-index':'Check for skip-worktree, assume-unchanged or submodules. Retry with a fully inspectable checkout.',
  'missing-head':'No local commit to compare. Verify the checkout and its Git history.',
  'different-commit':'Compare the saved and current commits. Reconcile the revisions and rerun checks.',
  'missing-patch':'The checkout is clean but the saved work includes a patch. Locate and review it before applying.',
  'local-edits':'The saved revision was clean. Review and preserve local edits before continuing.',
  'different-patch':'The selected patch differs from the saved changes. Compare both versions and rerun checks.',
  'unchecked-patch':'Local changes have not been compared. Review the paths and use project resume-preview --selected-patch with the approved paths on stdin.'
};

const remedies = {
  'verify-destination-binding': 'Check the host, realm, project and checkout IDs against the local registration.',
  'compare-target-checkout': 'Run project compare-transfer in the destination checkout with the reviewed document.',
  'request-new-review': 'Discard the expired document and request a fresh source review.',
  'reconcile-code-and-patch': 'Compare the Git commit and working changes. Restore missing files and resolve conflicts. Check for skip-worktree, assume-unchanged or submodules and retry with a fully inspectable checkout.',
  'link-task': 'Confirm the task UUID in the destination project history before linking it.',
  'reconcile-task-history': 'Reconcile the selected task and latest event on both devices. Preserve pending local records.',
  'confirm-return-event': 'Review the latest local event and confirm the prior writer has stopped before linking.',
  'verify-task-evidence': 'Compare the saved goal, unresolved items, next steps, revision and verification evidence on both devices.',
  'verify-in-checkout': 'Verify the changes in this checkout and record a fresh event here.',
  'verify-assignee': 'Review the assignment and select the assigned provider.',
  'verify-changes': 'Run the appropriate checks and record a new passing verification event.',
  'reconcile-ownership': 'Wait for the supervisor to confirm that the previous process tree has stopped.',
  'authenticate-source': 'Check the sender against the trusted pairing and current key epoch.',
  'review-transfer-bundle': 'Review the exact destination, provider, goal, unresolved items and next steps before approving.',
  'check-unsent-records': 'Confirm both devices have reconciled outstanding changes.',
  'confirm-current-permissions': 'Ask the current controller to verify the requested permissions.',
  'acquire-exclusive-claim': 'Obtain a single writer claim from the shared authority before launching.'
};
export function withGuidance(report,{transfer=false}={}) {
  const checkoutAction=transfer && report.codeIssue==='unchecked-patch'
    ? 'Review the local changes and run project compare-transfer --selected-patch with the approved paths and exact review document on stdin.'
    : codeGuidance[report.codeIssue];
  return {...report, resolutions:report.blockers.map(code=>({code,
    action:code==='review-unresolved'
      ? 'Unresolved items · '+report.unresolvedCount+'. Review the complete list in the original task record before continuing.'
      : code==='reconcile-code-and-patch' && Object.hasOwn(codeGuidance,report.codeIssue)
        ? checkoutAction
      : remedies[code] ?? 'Stop and review the unresolved condition.'}))};
}
