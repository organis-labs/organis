// @ts-check
(() => {
  const api = window.organisCollaboration;
  if (!api) return;

  /** @param {string} name */
  const field = name => /** @type {HTMLElement & {disabled?: boolean}} */ (document.querySelector(`#collaboration-${name}`));
  const room = /** @type {HTMLElement} */ (document.querySelector('#collaboration'));
  const prepare = /** @type {HTMLButtonElement} */ (document.querySelector('#prepare-collaboration'));
  const project = /** @type {HTMLSelectElement} */ (document.querySelector('#saved-project'));
  const prompt = /** @type {HTMLTextAreaElement} */ (document.querySelector('#codex-prompt'));
  const composer = /** @type {HTMLFormElement} */ (document.querySelector('#codex-question'));
  const codexActions = /** @type {HTMLElement} */ (document.querySelector('#chat-submit'));
  const reopen = field('reopen');
  let concealed = false;
  const launchError = field('launch-error');
  const roomSelect = /** @type {HTMLSelectElement} */ (document.querySelector('#room-select'));
  const roomName = /** @type {HTMLInputElement} */ (document.querySelector('#room-name'));
  const createRoomButton = /** @type {HTMLButtonElement} */ (document.querySelector('#room-create-button'));
  const roomMembers = /** @type {HTMLElement} */ (document.querySelector('#room-members'));
  const roomParticipants = /** @type {HTMLElement} */ (document.querySelector('#room-participants'));
  const addMember = {
    claude: /** @type {HTMLButtonElement} */ (document.querySelector('#room-add-claude')),
    codex: /** @type {HTMLButtonElement} */ (document.querySelector('#room-add-codex'))
  };
  /** @type {import('../../packages/runtime/src/collaboration-types.mjs').CollaborationRooms | undefined} */
  let roomState;
  const selectedRoom = () => roomState?.rooms.find(item => item.id === roomState?.selectedRoomId);
  const testEntry = /** @type {HTMLDetailsElement} */ (field('test-entry'));
  const testForm = /** @type {HTMLFormElement} */ (field('test-form'));

  /** @type {Partial<Record<import('../../packages/runtime/src/collaboration-types.mjs').CollaborationPhase, keyof typeof api>>} */
  const availableAction = {
    'ready-to-plan': 'plan',
    'ready-to-propose': 'propose',
    'awaiting-approval': 'apply',
    'ready-to-review': 'review',
    'revision-requested': 'revise'
  };
  const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'revision-limit']);
  const phases = {
    'ready-to-plan': 'Confirm what Claude will receive.',
    planning: 'Claude is preparing a plan.',
    'ready-to-propose': 'Confirm the brief before sending it to Codex.',
    proposing: 'Codex is preparing a replacement.',
    'awaiting-approval': 'Check the original and replacement before approving.',
    applying: 'Waiting for your decision in the approval dialog.',
    'ready-to-review': 'Confirm what Claude will receive for review.',
    reviewing: 'Claude is reviewing the applied change.',
    'revision-requested': 'Claude requested a revision.',
    completed: 'Review complete.',
    failed: 'The task failed.',
    cancelled: 'The task was cancelled.',
    interrupted: 'The task was interrupted.',
    'verification-required': 'Check the selected file before starting another task.',
    cancelling: 'Waiting for the active operation to stop.',
    'revision-limit': 'The revision limit was reached.'
  };
  const verdicts = { passed: 'Claude review passed', revision: 'Claude requested changes', failed: 'Claude review failed' };
  const stageNames = { plan: 'Claude plan', codex: 'Codex proposal', apply: 'File approval', review: 'Claude review' };
  const refreshError = 'Unable to refresh the collaboration. Retrying…';

  /** @type {import('../../packages/runtime/src/collaboration-types.mjs').CollaborationSnapshot | undefined} */
  let task;
  /** @type {string | undefined} */
  let pending;
  let cancelling = false;
  let refreshing = false;
  let generation = 0;
  /** @type {import('../../packages/runtime/src/collaboration-types.mjs').CollaborationRequest | undefined} */
  let command;
  let pollingFailed = false;

  /** @param {HTMLElement} element */
  function write(element, text = '') {
    if (element.textContent !== text) element.textContent = text;
  }

  /** @param {string} name @param {boolean} visible */
  function show(name, visible) {
    field(name).hidden = !visible;
  }

  function setError(message = '') {
    pollingFailed = false;
    write(field('error'), task ? message : '');
    write(launchError, task ? '' : message);
    launchError.hidden = Boolean(task) || !message;
  }

  // listRooms has no project metadata. Remember only IDs and local recency.
  // A restored task takes precedence over the project selected at creation.
  const search = /** @type {HTMLInputElement} */ (document.querySelector('#room-search'));
  const results = /** @type {HTMLOListElement} */ (document.querySelector('#room-results'));
  const hint = /** @type {HTMLElement} */ (document.querySelector('#room-hint'));
  const context = /** @type {HTMLElement} */ (document.querySelector('#room-context'));
  const localRooms = /** @type {HTMLButtonElement} */ (document.querySelector('#all-rooms'));
  const projectRooms = /** @type {HTMLButtonElement} */ (document.querySelector('#project-rooms'));
  const newRoom = /** @type {HTMLButtonElement} */ (document.querySelector('#new-room'));
  /** @type {Map<string, {projectId: string, opened: number}>} */
  const links = new Map();
  const prefix = 'organis.room.v1.';
  let all = false;
  let volatile = false;

  /** @param {string} id */
  function link(id) {
    const existing = links.get(id);
    if (existing) return existing;
    let value;
    try { value = JSON.parse(localStorage.getItem(prefix + id) ?? 'null'); }
    catch { volatile = true; }
    const entry = {
      projectId: typeof value?.projectId === 'string' ? value.projectId : '',
      opened: Number.isSafeInteger(value?.opened) ? value.opened : 0
    };
    links.set(id, entry);
    return entry;
  }

  /** @param {string} id @param {string} projectId @param {boolean} opened */
  function remember(id, projectId, opened) {
    const entry = link(id);
    if (!opened && entry.projectId === projectId) return;
    entry.projectId = projectId;
    if (opened) entry.opened = Date.now();
    try { localStorage.setItem(prefix + id, JSON.stringify(entry)); }
    catch { volatile = true; }
    renderList();
  }

  /** @param {string} id */
  function projectName(id) {
    if (!id) return 'Unassigned';
    const option = Array.from(project.options).find(item => item.value === id);
    return option?.text.split(/[\\/]/).pop() ?? 'Unregistered project';
  }

  /** @type {Map<string, {row: HTMLLIElement, button: HTMLButtonElement, title: HTMLSpanElement, detail: HTMLElement}>} */
  const visibleRooms = new Map();

  function renderList() {
    const query = search.value.trim().toLowerCase();
    const showAll = all || !project.value;
    projectRooms.disabled = !project.value;
    projectRooms.setAttribute('aria-pressed', String(!showAll));
    localRooms.setAttribute('aria-pressed', String(showAll));
    const matches = (roomState?.rooms ?? [])
      .filter(item => (showAll || link(item.id).projectId === project.value)
        && (item.name.toLowerCase().includes(query) || item.id.toLowerCase().includes(query)))
      .sort((a, b) => link(b.id).opened - link(a.id).opened);
    write(hint, concealed ? 'Show current collaboration to browse rooms.' :
      !roomState ? (pending ? 'Loading rooms…' : 'Rooms unavailable.') :
      !roomState.rooms.length ? 'No rooms on this device. Create a room to start.' :
      !matches.length ? (query ? 'No matches. Try another name or ID.' : 'No rooms here yet. Check All local rooms.') :
      volatile ? 'Room history may not persist.' : 'Recently opened · On this device');
    const ids = new Set(concealed ? [] : matches.map(item => item.id));
    for (const [id, entry] of visibleRooms) {
      if (!ids.has(id)) {
        entry.row.remove();
        visibleRooms.delete(id);
      }
    }
    if (concealed) return;
    let cursor = results.firstElementChild;
    for (const item of matches) {
      let entry = visibleRooms.get(item.id);
      if (!entry) {
        const row = document.createElement('li');
        const button = document.createElement('button');
        const title = document.createElement('span');
        const detail = document.createElement('small');
        button.type = 'button';
        button.append(title, detail);
        button.addEventListener('click', () => openSavedRoom(item.id));
        row.append(button);
        entry = { row, button, title, detail };
        visibleRooms.set(item.id, entry);
      }
      const { row, button, title, detail } = entry;
      if (title.textContent !== item.name) {
        write(title, item.name);
        button.title = item.name + ' · ' + item.id;
      }
      const current = item.id === roomState?.selectedRoomId;
      if (current !== button.hasAttribute('aria-current')) {
        if (current) button.setAttribute('aria-current', 'true');
        else button.removeAttribute('aria-current');
      }
      write(detail, projectName(link(item.id).projectId) + ' · ' + item.id.slice(0, 8));
      if (row !== cursor) results.insertBefore(row, cursor);
      cursor = row.nextElementSibling;
    }
  }

  function resetList() {
    all = false;
    search.value = '';
    renderList();
    render();
  }
  project.addEventListener('project-selection', resetList);
  search.addEventListener('input', renderList);
  projectRooms.addEventListener('click', () => { all = false; renderList(); });
  localRooms.addEventListener('click', () => { all = true; renderList(); });
  newRoom.addEventListener('click', () => roomName.focus());

  /** @param {KeyboardEvent} event */
  function navigate(event) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      search.value = '';
      renderList();
      search.focus();
      return;
    }
    if (results.inert) return;
    const buttons = Array.from(results.querySelectorAll('button'));
    const index = buttons.findIndex(button => button === document.activeElement);
    if (event.key === 'ArrowDown') buttons[index + 1]?.focus();
    else if (event.key === 'ArrowUp') (buttons[index - 1] ?? search).focus();
    else if (event.key === 'Enter' && event.target === search) buttons[0]?.click();
    else return;
    event.preventDefault();
  }
  search.addEventListener('keydown', navigate);
  results.addEventListener('keydown', navigate);

  function render() {
    const selected = selectedRoom();
    const running = Boolean(task && !terminal.has(task.phase));
    const roomControlsLocked = concealed || !roomState || running || Boolean(pending || cancelling);
    results.inert = roomControlsLocked;
    newRoom.disabled = roomControlsLocked;
    const owner = selected && link(selected.id).projectId;
    const differentProject = Boolean(owner && project.value && owner !== project.value
      && Array.from(project.options).some(option => option.value === owner));
    room.hidden = !task || (differentProject && !running);
    context.hidden = concealed || !selected || (differentProject && !running);
    write(context, selected && !concealed ? selected.name + ' · ' + projectName(owner || '') : '');
    roomSelect.value = selected?.id ?? '';
    roomSelect.disabled = roomControlsLocked || roomState?.rooms.length === 0;
    roomName.disabled = createRoomButton.disabled = roomControlsLocked;
    roomParticipants.hidden = concealed || !selected || differentProject;
    addMember.claude.hidden = Boolean(selected?.participants.claude);
    addMember.codex.hidden = Boolean(selected?.participants.codex);
    addMember.claude.disabled = addMember.codex.disabled = roomControlsLocked;
    const labels = [selected?.participants.claude && 'Claude (lead)', selected?.participants.codex && 'Codex'].filter(Boolean);
    write(roomMembers, labels.length ? labels.join(' · ') : 'No participants yet');
    prepare.disabled = concealed || Boolean(owner && owner !== project.value)
      || Boolean(task || pending || !selected?.participants.claude || !selected.participants.codex);
    codexActions.inert = concealed || running || pending === 'prepare';
    if (!task) {
      // Hiding the section alone leaves file contents in the DOM.
      for (const name of ['attempt', 'status', 'target', 'request', 'summary', 'instructions',
        'criteria', 'current', 'review-criteria', 'original', 'replacement', 'applied',
        'test-revision', 'test-records', 'verdict', 'review-summary', 'runs', 'error']) {
        write(field(name));
      }
      delete room.dataset.phase;
      return;
    }

    const { phase, plan, proposal, review, applied, tests = [], runs = [] } = task;
    room.dataset.phase = phase;
    write(field('status'), task.message || phases[phase] || '');
    write(field('target'), task.target ?? task.fileName);
    write(field('attempt'), `Attempt ${task.attempt} · ${task.revisionLimit} revision allowed`);
    show('brief', phase === 'ready-to-plan');
    write(field('request'), task.request);
    show('plan-view', Boolean(plan));
    write(field('summary'), plan?.summary);

    const assigning = phase === 'ready-to-propose';
    show('assignment', assigning);
    write(field('instructions'), assigning ? task.instructions ?? plan?.instructions : '');
    write(field('criteria'), assigning
      ? Array.isArray(plan?.criteria) ? plan.criteria.map(item => `• ${item}`).join('\n') : plan?.criteria
      : '');
    write(field('current'), assigning ? task.original : '');

    const acknowledge = phase === 'verification-required' && task.canAcknowledgeUncertainWrite;
    show('change', Boolean(proposal));
    write(field('change-heading'), acknowledge ? 'Compare the saved file with these versions'
      : applied ? 'Applied change' : 'Review the proposed replacement');
    show('review-scope', phase === 'ready-to-review');
    show('review-criteria', phase === 'ready-to-review');
    write(field('review-criteria'), phase === 'ready-to-review' ? plan?.criteria.map(item => `• ${item}`).join('\n') : '');
    write(field('original'), proposal?.original);
    write(field('replacement'), proposal?.replacement);
    show('applied', Boolean(applied));
    write(field('applied'), applied ? 'Approved replacement applied to this file.' : '');

    const canRecord = phase === 'ready-to-review' && Boolean(task.revision) && tests.length < 4;
    show('verification', Boolean(applied));
    show('test-entry', canRecord);
    show('test-records', tests.length > 0);
    write(field('test-status'), tests.length
      ? 'User-reported tests are shared with Claude.'
      : 'No test execution recorded. Claude’s review does not verify that tests ran.');
    write(field('test-revision'), canRecord ? `Applied revision: ${task.revision}` : '');
    const testEvidence = tests.map(({ command, actor, exitCode, result, revision }) =>
      `${command}\nRun by: ${actor} · Exit code: ${exitCode}\n${result}\nRevision: ${revision}`);
    write(field('test-records'), testEvidence.join('\n\n'));

    show('review-view', Boolean(review));
    write(field('verdict'), review ? verdicts[review.verdict] : '');
    write(field('review-summary'), review?.summary);
    show('history', Boolean(runs.length));
    const identifiers = `Room: ${task.roomId}\nTask: ${task.id}`;
    const executionRecords = runs.map(run => {
      const label = [stageNames[run.stage], run.state, `Attempt ${run.attempt}`].join(' · ');
      return `${label}\n${run.runId ?? run.id ?? ''}`;
    });
    write(field('runs'), [identifiers, ...executionRecords].join('\n\n'));

    for (const action of ['plan', 'propose', 'apply', 'review', 'revise']) {
      show(action, availableAction[phase] === action);
      field(action).disabled = Boolean(pending || cancelling);
    }
    field('record-test').disabled = Boolean(pending || cancelling);
    show('cancel', running && phase !== 'cancelling' && phase !== 'verification-required');
    field('cancel').disabled = cancelling;
    show('dismiss', phase === 'verification-required' ? acknowledge : terminal.has(phase));
    write(field('dismiss'), acknowledge ? 'I checked the file' : 'Close task');
    field('dismiss').disabled = Boolean(pending || cancelling);
  }

  /** @param {import('../../packages/runtime/src/collaboration-types.mjs').CollaborationSnapshot | null} snapshot */
  function update(snapshot) {
    const opened = !task && snapshot;
    if (snapshot?.id !== task?.id || snapshot?.attempt !== task?.attempt) {
      testForm.reset();
      testEntry.open = false;
      setError();
    }
    task = snapshot ?? undefined;
    if (task?.projectId && task.roomId === roomState?.selectedRoomId) remember(task.roomId, task.projectId, false);
    render();
    if (opened && !room.hidden) room.scrollIntoView({ block: 'nearest' });
  }

  async function refresh() {
    if (concealed || refreshing || pending === 'room') return;
    refreshing = true;
    const version = generation;
    try {
      const snapshot = await api.status();
      if (version === generation) {
        if (pollingFailed) setError();
        update(snapshot);
      }
    } catch {
      if (version === generation && task && !field('error').textContent) {
        setError(refreshError);
        pollingFailed = true;
      }
    } finally {
      refreshing = false;
    }
  }

  /** @param {string} action @param {() => ReturnType<typeof api.status>} operation */
  async function perform(action, operation) {
    if (concealed || pending || cancelling) return;
    pending = action;
    const version = ++generation;
    setError();
    render();
    try {
      const snapshot = await operation();
      if (version === generation && snapshot !== undefined) update(snapshot);
    } catch (error) {
      if (version === generation) setError(/** @type {Error} */ (error).message);
    } finally {
      if (!concealed) generation++;
      if (concealed && pending === 'room') reopen.disabled = false;
      pending = undefined;
      if (!roomState) renderList();
      render();
      void refresh();
    }
  }

  /** @param {import('../../packages/runtime/src/collaboration-types.mjs').CollaborationRooms} state */
  function setRooms(state) {
    if (concealed) return;
    const changedRoom = state.selectedRoomId !== roomState?.selectedRoomId;
    roomState = state;
    renderList();
    const placeholder = new Option('No room selected', '');
    placeholder.disabled = true;
    roomSelect.replaceChildren(placeholder, ...state.rooms.map(item => new Option(item.name, item.id)));
    if (changedRoom) {
      command = undefined;
      update(null);
    } else render();
  }

  /** @param {() => Promise<import('../../packages/runtime/src/collaboration-types.mjs').CollaborationRooms>} action */
  function changeRoom(action) {
    void perform('room', async () => {
      setRooms(await action());
      return api.status();
    });
  }

  document.querySelector('#room-create')?.addEventListener('submit', event => {
    event.preventDefault();
    const name = roomName.value.trim();
    if (!name || createRoomButton.disabled) return;
    const projectId = project.value;
    changeRoom(async () => {
      const state = await api.createRoom(name);
      if (!concealed && state.selectedRoomId) {
        remember(state.selectedRoomId, projectId, true);
      }
      roomName.value = '';
      search.value = '';
      return state;
    });
  });
  /** @param {string} id */
  function openSavedRoom(id) {
    if (roomSelect.disabled) return;
    const originalProject = project.value;
    void perform('room', async () => {
      const state = await api.openRoom(id);
      if (concealed) return null;
      setRooms(state);
      const snapshot = await api.status();
      if (concealed || state.selectedRoomId !== id) return null;
      const owner = snapshot?.projectId || link(id).projectId;
      remember(id, owner, true);
      if (owner && originalProject === project.value && owner !== project.value && !project.disabled
          && Array.from(project.options).some(option => option.value === owner)) {
        project.value = owner;
        project.dispatchEvent(new Event('change'));
      }
      context.focus();
      return snapshot;
    });
  }
  roomSelect.addEventListener('change', () => {
    const id = roomSelect.value;
    if (id) openSavedRoom(id);
  });
  for (const provider of /** @type {const} */ (['claude', 'codex'])) {
    addMember[provider].addEventListener('click', () => {
      const selected = selectedRoom();
      if (selected) changeRoom(() => api.addParticipant(selected.id, provider));
    });
  }

  prepare.addEventListener('click', () => {
    const selected = selectedRoom();
    const projectId = project.value;
    const request = prompt.value.trim();
    if (prepare.disabled || !selected?.participants.claude || !selected.participants.codex) return;
    if (!projectId || !request) {
      setError('Choose a project and describe the change first.');
      return;
    }
    if (!command || command.roomId !== selected.id || command.projectId !== projectId || command.request !== request) {
      command = { roomId: selected.id, projectId, request, commandId: crypto.randomUUID() };
    }
    const requestToSend = command;
    void perform('prepare', async () => {
      const prepared = await api.prepare(requestToSend);
      command = undefined;
      return prepared;
    });
  });

  for (const action of /** @type {const} */ (['plan', 'propose', 'apply', 'review', 'revise', 'dismiss'])) {
    field(action).addEventListener('click', () => {
      const activeTask = task;
      if (activeTask) void perform(action, () => api[action](activeTask.id, activeTask.attempt));
    });
  }

  field('cancel').addEventListener('click', async () => {
    if (!task || cancelling) return;
    cancelling = true;
    const version = ++generation;
    setError();
    render();
    try {
      const snapshot = await api.cancel(task.id, task.attempt);
      if (version === generation && snapshot !== undefined) update(snapshot);
    } catch (error) {
      if (version === generation) setError(/** @type {Error} */ (error).message);
    } finally {
      if (!concealed) generation++;
      cancelling = false;
      render();
      void refresh();
    }
  });

  testForm.addEventListener('submit', event => {
    event.preventDefault();
    if (task?.phase !== 'ready-to-review' || !task.revision) return;
    const form = new FormData(testForm);
    const record = {
      id: task.id, attempt: task.attempt, revision: task.revision,
      command: String(form.get('command')).trim(), actor: String(form.get('actor')).trim(),
      exitCode: Number(form.get('exitCode')), result: String(form.get('result')).trim()
    };
    void perform('record-test', async () => {
      const snapshot = await api.recordTest(record);
      testForm.reset();
      testEntry.open = false;
      return snapshot;
    });
  });

  composer.addEventListener('submit', event => {
    if (!codexActions.inert) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });
  composer.addEventListener('keydown', event => {
    if (!codexActions.inert || event.target !== prompt || event.isComposing
        || event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.stopPropagation();
  }, { capture: true });

  // Conceal only the local preview. Never cancel, approve or replay a command.
  window.organisProjects.onConceal(() => {
    search.value = '';
    if (!task && !pending && !refreshing && !cancelling && !concealed) {
      renderList();
      return;
    }
    generation++;
    concealed = true;
    roomSelect.replaceChildren();
    renderList();
    setError();
    update(null);
    reopen.hidden = false;
    reopen.disabled = pending === 'room';
    write(reopen, 'Show current collaboration');
  });

  reopen.addEventListener('click', async () => {
    if (!concealed || reopen.disabled) return;
    const version = ++generation;
    reopen.disabled = true;
    try {
      const rooms = await api.listRooms();
      if (version !== generation) return;
      const snapshot = await api.status();
      if (version !== generation) return;
      concealed = false;
      setRooms(rooms);
      update(snapshot);
      reopen.hidden = true;
    } catch {
      if (version === generation) write(reopen, 'Unable to load collaboration. Retry');
    } finally {
      if (concealed && version === generation) reopen.disabled = false;
    }
  });

  render();
  void perform('room', async () => {
    renderList();
    setRooms(await api.listRooms());
    return api.status();
  });
  setInterval(() => { if (task || pending) void refresh(); }, 1000);
})();
