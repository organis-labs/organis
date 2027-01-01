const execution = window.organisExecution;
const chooseWorkspace = document.querySelector('#choose-workspace');
const startFixture = document.querySelector('#start-fixture');
const fixtureMode = document.querySelector('#fixture-mode');
const executionStatus = document.querySelector('#execution-status');
const runsElement = document.querySelector('#runs');
let workspaceChosen = false;
let starting = false;
let refreshing = false;
let selectedId;
let commandId = crypto.randomUUID();
let lastSignature;
const terminalStates = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
let pollStatus = executionStatus.textContent;
let actionError = false;

function setActionStatus(message, isError = false) {
  actionError = isError;
  if (executionStatus.textContent !== message) executionStatus.textContent = message;
}

function setPollStatus(message, failed = false) {
  // Preserve action errors, but a polling failure must still replace a success notice.
  if (actionError || (!failed && executionStatus.textContent !== pollStatus)) return;
  if (executionStatus.textContent !== message) executionStatus.textContent = message;
  pollStatus = message;
}

async function refreshRuns() {
  if (refreshing) return;
  refreshing = true;
  try {
    const runs = await execution.list();
    const signature = JSON.stringify(runs);
    const changed = signature !== lastSignature;
    if (changed) {
      lastSignature = signature;
      const focusedRun = document.activeElement.closest('#runs li')?.dataset.runId;
      const focusedCancel = document.activeElement.classList.contains('cancel-run');
      runsElement.replaceChildren();
      for (const run of runs.slice(0, 50)) {
        const row = document.createElement('li');
        row.dataset.runId = run.id;
        row.dataset.state = run.state;
        const show = document.createElement('button');
        show.className = 'run-link';
        const stateLabel = run.ownershipRetained ? `${run.state} (termination unverified)` : run.state;
        show.textContent = `${stateLabel} · ${run.id.slice(0, 8)} · ${new Date(run.createdAt).toLocaleString()}`;
        show.addEventListener('click', async () => {
          selectedId = run.id;
          const panel = document.querySelector('#run-events').closest('details');
          if (panel) panel.open = true;
          await showEvents();
        });
        row.append(show);
        if (!terminalStates.has(run.state)) {
          const cancel = document.createElement('button');
          cancel.textContent = run.state === 'cancelling' ? 'Cancelling…' : 'Cancel';
          cancel.className = 'cancel-run';
          cancel.disabled = run.state === 'cancelling';
          cancel.addEventListener('click', async () => {
            cancel.disabled = true;
            try {
              await execution.cancel({ id: run.id, commandId: crypto.randomUUID() });
              setActionStatus('Cancellation requested. Waiting for process termination.');
              await refreshRuns();
            } catch (error) { setActionStatus(error.message, true); cancel.disabled = false; }
          });
          row.append(cancel);
        }
        runsElement.append(row);
      }
      if (focusedRun) {
        const row = runsElement.querySelector(`[data-run-id="${CSS.escape(focusedRun)}"]`);
        (focusedCancel ? row?.querySelector('.cancel-run:not(:disabled)') ?? row?.querySelector('.run-link') : row?.querySelector('.run-link'))?.focus();
      }
    }
    const selected = runs.find(run => run.id === selectedId);
    if (selectedId && (changed || !eventError.hidden || selectedId !== displayedRun ||
        (selected && !terminalStates.has(selected.state)))) await showEvents();
    setPollStatus(runs.length ? `${runs.length} saved run(s).` : 'No saved runs yet.');
  } catch (error) { setPollStatus(`Saved runs unavailable: ${error.message}`, true); }
  finally { refreshing = false; }
}

const eventPanel = document.querySelector('#run-events');
let displayedRun;
let lastSequence = 0;
let eventRequest = 0;
const eventError = document.querySelector('#event-error');

async function showEvents() {
  const id = selectedId;
  const request = ++eventRequest;
  if (id !== displayedRun) {
    displayedRun = id;
    lastSequence = 0;
    eventError.hidden = true;
    eventPanel.textContent = 'Loading events…';
  }
  try {
    const events = await execution.events(id, lastSequence);
    if (request !== eventRequest || selectedId !== id) return;
    // Sequences are shared across runs. Gaps are valid, replays are not new rows.
    let through = lastSequence;
    const fresh = [];
    for (const event of events) {
      if (event.runId !== id || !Number.isSafeInteger(event.sequence)) throw new Error('Invalid run event.');
      if (event.sequence <= lastSequence) continue;
      if (event.sequence <= through) throw new Error('Unordered run events.');
      through = event.sequence;
      fresh.push(event);
    }
    if (fresh.length) {
      // Keep the closing newline and bracket in a separate node so the
      // existing JSON stays selectable while later batches are inserted.
      const chunk = JSON.stringify(fresh, null, 2).slice(1, -2);
      if (!lastSequence) eventPanel.replaceChildren('[', chunk, '\n]');
      else eventPanel.insertBefore(document.createTextNode(',' + chunk), eventPanel.lastChild);
      lastSequence = through;
    } else if (!lastSequence && eventPanel.textContent !== '[]') eventPanel.textContent = '[]';
    eventError.hidden = true;
  } catch {
    if (request !== eventRequest || selectedId !== id) return;
    if (!lastSequence && eventPanel.textContent) eventPanel.textContent = '';
    eventError.hidden = false;
  }
}
chooseWorkspace.addEventListener('click', async () => {
  try {
    const selected = await execution.chooseWorkspace();
    if (selected) {
      document.querySelector('#workspace-path').textContent = selected;
      workspaceChosen = true;
      commandId = crypto.randomUUID();
      startFixture.disabled = starting;
    }
  } catch (error) { setActionStatus(error.message, true); }
});
fixtureMode.addEventListener('change', () => { commandId = crypto.randomUUID(); });
startFixture.addEventListener('click', async () => {
  if (starting || !workspaceChosen) return;
  starting = true;
  startFixture.disabled = true;
  chooseWorkspace.disabled = true;
  fixtureMode.disabled = true;
  try {
    const result = await execution.start({ mode: fixtureMode.value, commandId });
    selectedId = result.run.id;
    commandId = crypto.randomUUID();
    setActionStatus(`Run ${result.run.id.slice(0, 8)} acknowledged. Progress is saved locally.`);
    await refreshRuns();
  } catch (error) { setActionStatus(error.message, true); }
  finally { starting = false; startFixture.disabled = false; chooseWorkspace.disabled = false; fixtureMode.disabled = false; }
});
document.querySelector('#reconcile-runs').addEventListener('click', async () => {
  try {
    await execution.reconcile();
    setActionStatus('Reconciliation checked. Uncertain work is never restarted automatically.');
    await refreshRuns();
  } catch (error) { setActionStatus(error.message, true); }
});
refreshRuns();
setInterval(refreshRuns, 500);
