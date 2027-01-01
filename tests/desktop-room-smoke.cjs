// Run with node_modules/.bin/electron tests/desktop-room-smoke.cjs
const { app, BrowserWindow, ipcMain } = require('electron');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = mkdtempSync(path.join(tmpdir(), 'organis-rooms-'));
app.setPath('userData', path.join(root, 'profile'));
const desktop = path.resolve(__dirname, '../apps/desktop');
const projects = ['Atlas', 'Beacon'].map(name => ({ id: randomUUID(), path: '/demo/' + name, status: 'available' }));


async function smoke() {
  const { openCollaborationJournal, createCollaboration } = await import('../packages/runtime/src/collaboration.mts');
  const journal = openCollaborationJournal(root);
  journal.create('Navigation review');
  const id = journal.list().selectedRoomId;

  // Simulate an existing saved task without invoking any provider or opening a file.
  journal.addParticipant(id, 'codex');
  journal.addParticipant(id, 'claude');
  const snapshot = { id: randomUUID(), participants: journal.list().rooms[0].participants, roomId: id, projectId: projects[0].id, phase: 'completed',
    attempt: 1, revisionLimit: 1, target: 'navigation.md', message: 'Navigation review complete.',
    runs: [], tests: [], request: 'Check the sidebar at compact widths.' };
  journal.write(snapshot);
  const runtime = createCollaboration({ journal });
  for (const method of ['listRooms', 'createRoom', 'openRoom', 'status']) {
    ipcMain.handle('collaboration:' + method, (_, ...args) => runtime[method](...args));
  }
  ipcMain.handle('projects:list', () => projects);
  ipcMain.handle('projects:preview', (_, projectId) => ({
    project: projects.find(p => p.id === projectId), paths: [], requested: {}, reason: ''
  }));
  ipcMain.handle('collection:status', () => 'off');
  const events = [{ runId: 'sample-a', sequence: 2, type: 'run_created' }];
  const cursors = [];
  ipcMain.handle('execution:list', () => [{ id: 'sample-a', state: 'running', createdAt: 0 }]);
  ipcMain.handle('execution:events', (_, runId, after) => {
    cursors.push(after);
    return events.filter(event => event.runId === runId && event.sequence > after);
  });
  ipcMain.handle('updates:status', () => ({ phase: 'disabled', currentVersion: 'test' }));
  const win = new BrowserWindow({ show: false, width: 1120, height: 780, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(desktop, 'preload.cjs') } });
  const wc = win.webContents;
  const errors = [];
  wc.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  async function load() {
    await win.loadFile(path.join(desktop, 'index.html'));
    await wc.executeJavaScript(`
      window.el = id => document.getElementById(id);
      window.waitFor = async fn => {
        for (let i = 0; i < 100; i++) {
          if (fn()) return;
          await new Promise(resolve => setTimeout(resolve, 30));
        }
        throw Error(String(fn));
      };
      window.selectProject = async index => {
        el('saved-project').selectedIndex = index;
        el('saved-project').dispatchEvent(new Event('change'));
        await waitFor(() => !el('saved-project').disabled);
      };
      window.createRoom = async name => {
        el('room-name').value = name;
        el('room-create').requestSubmit();
        await waitFor(() => !el('room-create-button').disabled && !el('room-name').value);
      };
      window.key = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles:true}));
      window.query = value => {
        el('room-search').value = value;
        el('room-search').dispatchEvent(new Event('input'));
      };
      waitFor(() => !el('room-select').disabled && el('saved-project').options.length === 3)
    `);
  }
  async function capture(name) {
    await wc.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    assert.deepEqual(await wc.executeJavaScript(`['body','.workspace','.conversation','.composer'].filter(s => {
      const node = document.querySelector(s);
      return node.scrollWidth > node.clientWidth + 1;
    })`), []);
    writeFileSync(path.join(root, name + '.png'), (await wc.capturePage()).toPNG());
  }
  await load();
  await wc.executeJavaScript(`(async () => {
    await selectProject(2);
    if (el('room-results').children.length) throw Error('Other project leaked');
    await createRoom('Navigation review');
    await selectProject(1);
    await createRoom('Plan the next release');
    await createRoom('Keyboard shortcuts');
  })()`);
  await load();
  assert.equal(await wc.executeJavaScript(`(async () => {
    await selectProject(1);
    return el('room-results').children.length;
  })()`), 3);
  await wc.executeJavaScript(`(async () => {
    const originalRow = el('room-results').lastElementChild;
    query('NAVIGATION');
    if (originalRow !== el('room-results').firstElementChild) throw Error('Recreated matching room');
    el('room-search').focus();
    key('ArrowDown');
    if (!document.activeElement.matches('#room-results button')) throw Error('Keyboard focus');
    key('ArrowUp');
    key('Enter');
    await waitFor(() => !el('room-select').disabled && !el('collaboration').hidden);
    el('room-search').focus();
    key('Escape');
    if (originalRow !== el('room-results').firstElementChild) throw Error('Recreated selected room');
    el('room-search').blur();
    el('workspace').scrollTop = 0;
  })()`);
  assert.equal(journal.list().selectedRoomId, id);
  assert.equal(await wc.executeJavaScript("el('collaboration-target').textContent"), snapshot.target);
  await capture('wide');
  win.setContentSize(640, 480);
  await wc.executeJavaScript("waitFor(() => innerWidth === 640 && innerHeight === 480)");
  await wc.executeJavaScript(`el('workspace').open = false;
    document.querySelector('[data-tool="rooms"]').click();
    if (!el('workspace').open || document.activeElement !== el('room-search')) throw Error('Compact shortcut');
    el('room-search').blur();`);
  await capture('compact');
  assert.ok(await wc.executeJavaScript(`document.querySelector('#room-results button').getBoundingClientRect().bottom
    <= el('workspace').getBoundingClientRect().bottom`));
  assert.equal(await wc.executeJavaScript("query('missing'); el('room-hint').textContent.startsWith('No matches')"), true);
  await wc.executeJavaScript(`(async () => {
    await selectProject(2);
    el('all-rooms').click();
    query('${id}');
    el('room-results').querySelector('button').click();
    await waitFor(() => !el('room-select').disabled && el('saved-project').selectedIndex === 1);
  })()`);
  await wc.executeJavaScript(`(async () => {
    document.querySelector('.run-link').click();
    await waitFor(() => el('run-events').textContent.includes('run_created'));
    window.firstBatch = el('run-events').childNodes[1];
  })()`);
  events.push({ runId: 'sample-a', sequence: 7, type: 'progress' });
  assert.equal(await wc.executeJavaScript(`(async () => {
    await waitFor(() => el('run-events').textContent.includes('progress'));
    if (firstBatch !== el('run-events').childNodes[1]) throw Error('Replaced initial batch');
    return el('run-events').textContent;
  })()`), JSON.stringify(events, null, 2));
  assert.deepEqual(cursors.slice(0, 2), [0, 2]);
  assert.deepEqual(errors, []);
  console.log('Desktop room smoke passed', root);
}
app.whenReady().then(smoke).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
