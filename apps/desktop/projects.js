const projectApi = window.organisProjects;
const projectSelect = document.querySelector('#saved-project');
const projectStatus = document.querySelector('#project-status');
const projectDetails = document.querySelector('#project-details');
const projectDraft = document.querySelector('#project-draft');
const projectAccess = document.querySelector('#project-access');
const projectRemove = document.querySelector('#remove-project');
const projectFile = document.querySelector('#pick-project-file');
const projectFolder = document.querySelector('#pick-project-folder');
const projectSave = document.querySelector('#save-project-path');
const projectActions = [projectSelect, ...document.querySelectorAll('#projects button, #projects select')];
let draft;

function clearDraft() {
  draft = undefined;
  projectDraft.hidden = true;
}

const viewTask = document.querySelector('#view-task');
const taskStatus = document.querySelector('#task-status');
const taskDetails = document.querySelector('#task-details');
let taskGeneration = 0;
const deviceButton = document.querySelector('#view-devices');
const devices = document.querySelector('#device-details');
let deviceGeneration = 0;

function resetDevices() {
  deviceGeneration++;
  deviceButton.disabled = true;
  deviceButton.textContent = 'View realm devices';
  devices.hidden = true;
  devices.replaceChildren();
}

deviceButton.addEventListener('click', async () => {
  const id = projectSelect.value;
  if (!id || deviceButton.disabled) return;
  if (!devices.hidden) {
    resetDevices();
    deviceButton.disabled = false;
    return;
  }
  const ticket = ++deviceGeneration;
  deviceButton.disabled = true;
  const field = (label,detail) => {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = detail;
    devices.append(dt,dd);
  };
  try {
    const snapshot = await projectApi.devices(id);
    if (ticket !== deviceGeneration || projectSelect.value !== id) return;
    field('Controller',snapshot.controllerId);
    field('Scope',snapshot.realmId + ' · Offline snapshot. No execution access granted.');
    for (const device of snapshot.devices) {
      field(device.label, [device.deviceId,device.role,device.status,'generation ' + device.generation,
        device.version ?? 'Unknown version',device.lastSeen === null ? 'Never seen' : new Date(device.lastSeen).toLocaleString()].join(' · '));
      for (const key of ['tools','models','skills','permissions']) field(key,device[key].join(', ') || 'None reported');
    }
    for (const task of snapshot.tasks) {
      field(task.state,[task.parentTaskId,task.taskId,task.deviceId,'generation ' + task.generation,task.failure].filter(Boolean).join(' · '));
    }
  } catch {
    if (ticket !== deviceGeneration || projectSelect.value !== id) return;
    devices.replaceChildren();
    field('Unavailable','Choose a linked project with an available checkout.');
  }
  devices.hidden = false;
  deviceButton.textContent = 'Hide devices';
  deviceButton.disabled = false;
});

function resetTask() {
  taskGeneration++;
  taskDetails.replaceChildren();
  taskDetails.hidden = true;
  taskStatus.parentElement.removeAttribute('data-warning');
  viewTask.textContent = 'View local task';
  viewTask.disabled = true;
  taskStatus.textContent = 'Select a trusted project above or register one in Settings.';
}

function showTask({ checkout, handoff, comparison, history }) {
  const field = (name, value) => {
    if (!value) return;
    const label = document.createElement('dt');
    const data = document.createElement('dd');
    label.textContent = name;
    data.textContent = value;
    taskDetails.append(label, data);
  };
  const warnings = {
    'transfer-required': 'Uncommitted changes need a separate transfer. Review both copies before continuing.',
    'different-commit': 'Commits differ. Compare the checkout and the saved task before continuing.',
    'same-commit': 'The saved commit matches this checkout.',
    unknown: 'No verified commit comparison.'
  };
  taskStatus.parentElement.toggleAttribute('data-warning', ['different-commit', 'transfer-required'].includes(comparison));
  taskStatus.textContent = warnings[comparison] + ' Read only. No agent started.';
  const { current, journal } = handoff;
  if (['v1', 'manual', 'legacy'].includes(current?.state)) {
    field('Task', current.taskId);
    field('Goal', current.goal);
    field('Status', current.status);
    field('Next actions', current.next);
    field('Verification', current.verification);
    field('Saved commit', current.commit);
  } else {
    const state = current?.state ?? handoff.state;
    field('Task', state === 'missing' ? 'No saved task in this checkout.' : 'Task unavailable (' + state + ').');
  }
  if (history) {
    field('Project ID', history.binding.logicalProjectId);
    field('Checkout ID', history.binding.checkoutId);
    for (const task of history.tasks) field(task.taskId, task.title);
    for (const run of history.runs ?? []) {
      field(run.state, [run.taskId,run.checkoutId,run.runId,run.attemptId,run.session?.sessionId].filter(Boolean).join(' · '));
    }
    for (const entry of history.memory ?? []) {
      const {latest} = entry;
      field('Handoff', entry.taskId + ' · ' + entry.comparison);
      if (entry.execution) {
        const run = entry.execution.latest;
        field('Latest execution', run.state + ' · ' + run.eventId);
        if (run.ownershipRetained) field('Execution warning', 'Confirm termination before retrying.');
      }
      field(latest.source === 'runtime' ? 'Review required' : 'Last decision', latest.decision);
      field('Reason', latest.rationale);
      field('Evidence', latest.eventId);
      field('Unresolved', latest.unresolved.join('\n'));
      field('Next', latest.next.join('\n'));
    }
    for (const edge of history.edges) field(edge.kind, edge.from + ' → ' + edge.to);
  }
  field('Checkout', checkout.path);
  field(checkout.detached ? 'Detached HEAD' : checkout.branch, checkout.commit || 'No commits');
  if (journal?.state === 'ok') field('Recent journal', journal.tail);
  taskDetails.hidden = false;
  viewTask.textContent = 'Hide task';
}

viewTask.addEventListener('click', async () => {
  const id = projectSelect.value;
  if (!id || viewTask.disabled) return;
  if (!taskDetails.hidden) {
    resetTask();
    enableTask();
    return;
  }
  const generation = ++taskGeneration;
  viewTask.disabled = true;
  taskStatus.textContent = 'Reading local Git status and task notes…';
  try {
    const preview = await projectApi.task(id);
    if (generation === taskGeneration && projectSelect.value === id) showTask(preview);
  } catch {
    if (generation === taskGeneration) taskStatus.textContent = 'Local preview unavailable. Check the registered Git folder and refresh in Settings.';
  } finally {
    if (generation === taskGeneration) viewTask.disabled = false;
  }
});

function enableTask() {
  viewTask.disabled = false;
  taskStatus.textContent = 'Check Git and read notes offline in a trusted checkout. Previewing never resumes work.';
}

async function renderProject() {
  resetDevices();
  resetTask();
  projectDetails.replaceChildren();
  if (!projectSelect.value) return;
  const preview = await projectApi.preview(projectSelect.value);
  if (preview.project.status !== 'available') taskStatus.textContent = 'Project unavailable. Check the folder and refresh in Settings.';
  else if (preview.paths.length) taskStatus.textContent = 'Preview unavailable for projects with additional path rules.';
  else { enableTask(); deviceButton.disabled = false; }
  const description = document.createElement('p');
  const { sandbox, approvalMode, commandNetwork } = preview.requested;
  description.textContent = `Selected project: ${projectSelect.selectedOptions[0].textContent}. Requested: ${sandbox}, ${approvalMode} approval, command network ${commandNetwork ? 'enabled' : 'disabled'}. Effective policy unavailable. ${preview.reason}`;
  projectDetails.append(description);
  const paths = document.createElement('ul');
  for (const entry of preview.paths) {
    const item = document.createElement('li');
    item.textContent = `${entry.path} (${entry.kind}, requested ${entry.access}, ${entry.status}) `;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove path';
    remove.addEventListener('click', () => act(async () => {
      await projectApi.removePath({ projectId: preview.project.id, pathId: entry.id });
      await renderProject();
    }));
    item.append(remove);
    paths.append(item);
  }
  projectDetails.append(paths);
}

async function refresh(selected = projectSelect.value) {
  resetDevices();
  resetTask();
  const projects = await projectApi.list();
  projectSelect.replaceChildren(new Option('Select a project', ''));
  for (const project of projects) projectSelect.add(new Option(`${project.path} (${project.status})`, project.id));
  if (projects.some(project => project.id === selected)) projectSelect.value = selected;
  await renderProject();
}

let busy = false;
async function act(action) {
  if (busy) return;
  busy = true;
  for (const control of projectActions) control.disabled = true;
  try {
    await action();
    projectStatus.textContent = 'Registry saved on this device. No agent permissions are active.';
  } catch (error) {
    projectStatus.textContent = error.message;
  } finally {
    busy = false;
    for (const control of projectActions) control.disabled = false;
    projectFile.disabled = projectFolder.disabled = projectRemove.disabled = !projectSelect.value;
  }
}

async function pick(kind) {
  clearDraft();
  draft = await projectApi.pick({ kind, projectId: projectSelect.value });
  if (!draft) return;
  draft.project = kind === 'project';
  projectAccess.value = 'read';
  projectAccess.closest('label').hidden = draft.project;
  document.querySelector('#project-picked-path').textContent = `${draft.path} (${draft.kind}). Saved until removed.`;
  projectSave.textContent = draft.project ? 'Register project' : 'Save requested access';
  projectDraft.hidden = false;
}

document.querySelector('#pick-project').addEventListener('click', () => act(() => pick('project')));
projectFile.addEventListener('click', () => act(() => pick('file')));
projectFolder.addEventListener('click', () => act(() => pick('directory')));
projectSelect.addEventListener('change', () => act(async () => { clearDraft(); await renderProject(); }));
document.querySelector('#refresh-projects').addEventListener('click', () => act(async () => { clearDraft(); await refresh(); }));
projectRemove.addEventListener('click', () => act(async () => {
  clearDraft();
  await projectApi.removeProject(projectSelect.value);
  await refresh();
}));
projectSave.addEventListener('click', () => act(async () => {
  const selection = draft;
  clearDraft();
  const saved = await projectApi.save({ token: selection.token, access: projectAccess.value });
  if (selection.project) await refresh(saved.id);
  else await renderProject();
}));
act(() => refresh());
