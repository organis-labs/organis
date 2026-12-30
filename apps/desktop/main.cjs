const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createUpdateController } = require('./updates.cjs');
const { createMacUpdateProfile } = require('./mac-update-profile.cjs');
const { createExecutionController } = require('./execution.cts');
const { createAgentController } = require('./agents.cjs');
const { registerProjectHandlers } = require('./projects.cjs');
const { mkdtempSync, mkdirSync, rmdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');

const unavailableSmoke = process.argv.includes('--smoke-runtime-unavailable');
const smoke = process.argv.includes('--smoke-test') || unavailableSmoke;
const updateProfile = process.platform === 'darwin' && app.isPackaged && !smoke
  ? createMacUpdateProfile({ app }) : null;
updateProfile?.restore();
let smokeTimer;
let mainWindow;
let updates;
let execution;
let agents;
let quitting = false;
const smokeRoot = smoke ? mkdtempSync(path.join(tmpdir(), 'organis-desktop-smoke-')) : null;
if (smoke) {
  app.setPath('userData', path.join(smokeRoot, 'profile'));
  mkdirSync(path.join(smokeRoot, 'workspace'));
  if (unavailableSmoke) writeFileSync(path.join(smokeRoot, 'state'), 'Deliberately invalid state directory for smoke test');
}
if (!smoke && !app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});
async function finishSmoke(code) {
  clearTimeout(smokeTimer);
  try { await agents?.close(); await execution?.close(); }
  catch (error) { console.error(error.message); code = 1; }
  updates?.dispose();
  // Chromium profile handles can remain open until app exit on Windows.
  if (smokeRoot) { try { rmSync(path.join(smokeRoot, 'state'), { recursive: true, force: true }); } catch {} }
  app.exit(code);
}
const documentURL = pathToFileURL(path.join(__dirname, 'index.html')).href;
function trustedSender(event) {
  return mainWindow && !mainWindow.isDestroyed()
    && event.sender === mainWindow.webContents
    && event.senderFrame === mainWindow.webContents.mainFrame
    && event.senderFrame.url === documentURL;
}
const collection=require('./collection-session.cjs').collectionSession({ipcMain,trustedSender});
function createWindow() {
  const window = new BrowserWindow({
    width: 1000, height: 720, minWidth: 640, minHeight: 480,
    title: `Organis ${app.getVersion()}`, show: !smoke,
    backgroundColor: '#faf4ea',
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true,
      preload: path.join(__dirname, 'preload.cjs') }
  });
  mainWindow = window;
  window.on('closed', () => { collection.stop(window); execution?.cancelWindowActions(); });
  window.webContents.on('did-start-navigation', ({ isSameDocument, isMainFrame }) => {
    if (isMainFrame && !isSameDocument && window.webContents.getURL() === documentURL) { collection.stop(window); execution?.cancelWindowActions(); }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('render-process-gone', () => {
    collection.stop(window);
    execution?.cancelWindowActions();
    if (smoke) app.exit(1);
  });
  if (smoke) {
    smokeTimer = setTimeout(() => { console.error('Desktop smoke timed out'); app.exit(1); }, 45000);
    window.webContents.once('did-fail-load', () => app.exit(1));
    window.webContents.once('did-finish-load', async () => {
      try {
        const state = await window.webContents.executeJavaScript('({title:document.querySelector("h1").textContent, requireType:typeof require, processType:typeof process})');
        if (state.title !== 'Organis' || state.requireType !== 'undefined' || state.processType !== 'undefined') throw new Error('Unexpected renderer content or Node exposure');
        await window.webContents.executeJavaScript(`(async () => {
          document.querySelector('#check-codex').click();
          const deadline = Date.now() + 10000;
          while (document.querySelector('#check-codex').disabled) {
            if (Date.now() > deadline) throw new Error('Codex check did not finish');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          if (!document.querySelector('#codex-status').textContent.includes('Select an absolute path')) throw new Error('Missing Codex error not shown');
          const usage = document.querySelector('#codex-usage');
          if (typeof window.organisAgents.codexUsage !== 'function' || usage.disabled) throw new Error('Usage check unavailable');
          usage.click();
          while (usage.disabled) {
            if (Date.now() > deadline) throw new Error('Usage check did not finish');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          if (!document.querySelector('#codex-status').textContent.includes('Account usage unavailable'))
            throw new Error('Missing usage must not imply available quota');
        })()`);
        console.log('ORGANIS_DESKTOP_CODEX_CHECK_SMOKE_OK');
        await window.webContents.executeJavaScript(`(async () => {
          const check = document.querySelector('#check-claude');
          check.click();
          const deadline = Date.now() + 10000;
          while (check.disabled) {
            if (Date.now() > deadline) throw new Error('Claude check did not finish');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          if (!document.querySelector('#claude-status').textContent.includes('Select an absolute path')) {
            throw new Error('Missing Claude error not shown');
          }
        })()`);
        console.log('ORGANIS_DESKTOP_CLAUDE_CHECK_SMOKE_OK');
        if (unavailableSmoke) {
          await window.webContents.executeJavaScript(`(async () => {
            const deadline = Date.now() + 10000;
            while (!document.querySelector('#execution-status').textContent.includes('unavailable') || !document.querySelector('#app-version').textContent) {
              if (Date.now() > deadline) throw new Error('Runtime failure was not shown');
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            const state = await window.organisUpdates.status();
            if (!state.currentVersion || !document.querySelector('#app-version').textContent) throw new Error('Updater unavailable after runtime failure');
            let changes = 0;
            const observer = new MutationObserver(() => changes++);
            observer.observe(document.querySelector('#execution-status'), { childList: true, characterData: true, subtree: true });
            await new Promise(resolve => setTimeout(resolve, 1200));
            observer.disconnect();
            if (changes) throw new Error('Unchanged runtime error was announced again');
          })()`);
          console.log('ORGANIS_DESKTOP_UNAVAILABLE_SMOKE_OK');
          await finishSmoke(0);
          return;
        }
        await window.webContents.executeJavaScript(`(async () => {
          document.querySelector('#choose-workspace').click();
          const deadline = Date.now() + 10000;
          while (document.querySelector('#start-fixture').disabled) {
            if (Date.now() > deadline) throw new Error('Workspace selection timed out');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        })()`);
        // Remove only the empty synthetic workspace to exercise a real IPC failure.
        rmdirSync(path.join(smokeRoot, 'workspace'));
        await window.webContents.executeJavaScript(`(async () => {
          document.querySelector('#start-fixture').click();
          const status = document.querySelector('#execution-status');
          const deadline = Date.now() + 10000;
          while (document.querySelector('#start-fixture').disabled || !/workspace|ENOENT/i.test(status.textContent)) {
            if (Date.now() > deadline) throw new Error('Missing workspace failure was not shown');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          const message = status.textContent;
          let changes = 0;
          const observer = new MutationObserver(() => changes++);
          observer.observe(status, { childList: true, characterData: true, subtree: true });
          await new Promise(resolve => setTimeout(resolve, 1200));
          observer.disconnect();
          if (status.textContent !== message || changes) throw new Error('Polling replaced or repeated the action error');
          if ((await window.organisExecution.list()).length) throw new Error('Failed start created a run');
        })()`);
        mkdirSync(path.join(smokeRoot, 'workspace'));
        writeFileSync(path.join(smokeRoot, 'workspace', 'context.txt'), 'Synthetic context');
        await window.webContents.executeJavaScript(`(async () => {
          const click = id => document.getElementById(id).click();
          const idle = async () => {
            const deadline = Date.now() + 5000;
            while (document.querySelector('#refresh-projects').disabled) {
              if (Date.now() > deadline) throw new Error('Project registry timed out');
              await new Promise(resolve => setTimeout(resolve, 50));
            }
          };
          await idle();
          click('pick-project');
          await idle();
          if (document.querySelector('#project-draft').hidden) throw new Error('Project confirmation missing');
          click('save-project-path');
          await idle();
          const id = document.querySelector('#saved-project').value;
          if (!id) throw new Error('Project was not selected after registration');
          click('pick-project-file');
          await idle();
          click('save-project-path');
          await idle();
          const preview = await window.organisProjects.preview(id);
          if (preview.executionAvailable || preview.effective !== null || preview.paths[0]?.kind !== 'file'
              || preview.paths[0].access !== 'read' || !document.querySelector('#project-details').textContent.includes('Effective policy unavailable')) {
            throw new Error('Unexpected project permission preview');
          }
          click('remove-project');
          await idle();
          if ((await window.organisProjects.list()).length) throw new Error('Project was not removed');
        })()`);
        console.log('ORGANIS_DESKTOP_PROJECT_REGISTRY_SMOKE_OK');
        await window.webContents.executeJavaScript(`(async () => {
          const field = id => document.getElementById(id);
          const wait = async predicate => {
            const deadline = Date.now() + 5000;
            while (!predicate()) {
              if (Date.now() > deadline) throw new Error('Room management did not finish');
              await new Promise(resolve => setTimeout(resolve, 50));
            }
          };
          await wait(() => !field('room-create-button').disabled);
          field('room-name').value = 'Smoke room';
          field('room-create').requestSubmit();
          await wait(() => field('room-select').value && !field('room-add-claude').disabled);
          field('room-add-claude').click();
          await wait(() => field('room-add-claude').hidden && !field('room-add-codex').disabled);
          field('room-add-codex').click();
          await wait(() => !field('prepare-collaboration').disabled);
          const { selectedRoomId, rooms } = await window.organisCollaboration.listRooms();
          if (rooms.length !== 1 || rooms[0].id !== selectedRoomId || selectedRoomId !== field('room-select').value
              || rooms[0].name !== 'Smoke room' || !rooms[0].participants.claude || !rooms[0].participants.codex) {
            throw new Error('The renderer room does not match the saved room');
          }
        })()`);
        console.log('ORGANIS_DESKTOP_ROOMS_SMOKE_OK');
        await window.webContents.executeJavaScript(`(async () => {
          const wait = async predicate => {
            const deadline = Date.now() + 15000;
            while (!predicate()) {
              if (Date.now() > deadline) throw new Error('Renderer execution check timed out: ' + document.querySelector('#execution-status').textContent);
              await new Promise(resolve => setTimeout(resolve, 50));
            }
          };
          document.querySelector('#choose-workspace').click();
          await wait(() => !document.querySelector('#start-fixture').disabled);
          document.querySelector('#start-fixture').click();
          await wait(() => document.querySelector('#runs li[data-state="completed"]'));
          const mode = document.querySelector('#fixture-mode');
          mode.value = 'wait'; mode.dispatchEvent(new Event('change'));
          document.querySelector('#start-fixture').click();
          await wait(() => document.querySelector('#runs li[data-state="running"] .cancel-run'));
          document.querySelector('#runs li[data-state="running"] .cancel-run').click();
          await wait(() => document.querySelector('#runs li[data-state="cancelled"]'));
          const runs = await window.organisExecution.list();
          const completed = runs.find(run => run.state === 'completed');
          const events = await window.organisExecution.events(completed.id);
          if (!events.length || !runs.some(run => run.state === 'cancelled')) throw new Error('Missing persisted execution evidence');
          const panel = document.querySelector('#run-events').closest('details');
          panel.open = false;
          document.querySelector('.run-link').click();
          await wait(() => panel.open && document.querySelector('#run-events').textContent.includes('run_created'));
          panel.open = false;
          await new Promise(resolve => setTimeout(resolve, 700));
          if (panel.open) throw new Error('Polling reopened a manually closed events panel');
          return true;
        })()`);
        console.log('ORGANIS_DESKTOP_EXECUTION_SMOKE_OK');
        await require('./vault-smoke.cjs')(window,smokeRoot,collection);
        console.log('ORGANIS_DESKTOP_VAULT_COLLECTION_OK');
        console.log('ORGANIS_DESKTOP_SMOKE_OK');
        await finishSmoke(0);
      } catch (error) { console.error(error.message); await finishSmoke(1); }
    });
  }
  window.loadFile(path.join(__dirname, 'index.html'));
}
app.whenReady().then(async () => {
  agents = await createAgentController({ app, trustedSender, getWindow: () => mainWindow,
    smokeExecutable: smoke ? path.join(smokeRoot, 'codex-missing') : undefined });
  execution = await createExecutionController({
    app, trustedSender, getWindow: () => mainWindow,
    stateDir: smoke ? path.join(smokeRoot, 'state') : undefined,
    smokeWorkspace: smoke ? path.join(smokeRoot, 'workspace') : undefined,
    getCodexExecutable: agents.getExecutable,
    getClaudeExecutable: agents.getClaudeExecutable,
    getCodexModel: agents.getCodexModel, getClaudeModel: agents.getClaudeModel
  });
  registerProjectHandlers({
    app, trustedSender, getWindow: () => mainWindow,
    stateDir: smoke ? path.join(smokeRoot, 'state') : undefined,
    smokeWorkspace: smoke ? path.join(smokeRoot, 'workspace') : undefined
  });
  // Smoke builds load the same updater and its packaged dependencies without
  // making a network request. Missing production dependencies must fail CI.
  const packagedUpdater = app.isPackaged ? require('electron-updater').autoUpdater : null;
  const feedLocation = app.isPackaged
    ? path.join(process.resourcesPath, 'runtime/src/release-feed.mjs')
    : path.join(__dirname, '../../packages/runtime/src/release-feed.mjs');
  const loadFeedModule = () => import(pathToFileURL(feedLocation).href);
  if (smoke && app.isPackaged) {
    const { desktopFeed } = await loadFeedModule();
    if (typeof desktopFeed !== 'function') throw new Error('Packaged release feed export unavailable');
    console.log('ORGANIS_DESKTOP_FEED_IMPORT_SMOKE_OK');
  }
  const disabledReason = smoke ? 'smoke-test' : !app.isPackaged ? 'development'
    : process.platform === 'linux' && !process.env.APPIMAGE ? 'appimage-required' : null;
  updates = createUpdateController({
    updater: disabledReason ? null : packagedUpdater,
    currentVersion: app.getVersion(), disabledReason,
    prepareInstall: updateProfile?.prepare,
    resolveFeed: async () => {
      const { desktopFeed } = await loadFeedModule();
      return desktopFeed(app.getVersion());
    },
    onState: state => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.getURL() === documentURL) {
        mainWindow.webContents.send('updates:state', state);
      }
    }
  });
  for (const [channel, action] of Object.entries({ status: updates.snapshot, check: updates.check, install: updates.install })) {
    ipcMain.handle(`updates:${channel}`, event => {
      if (!trustedSender(event)) throw new Error('Update request denied');
      return action();
    });
  }
  createWindow();
  updates.start();
}).catch(error => { console.error(`Startup failed: ${error.message}`); app.exit(1); });
app.on('before-quit', event => {
  collection.stop();
  updates?.dispose();
  if (!quitting && execution) {
    event.preventDefault();
    quitting = true;
    Promise.all([agents?.close(), execution.close()]).then(() => app.quit()).catch(error => {
      console.error(`Execution shutdown failed: ${error.message}`);
      app.exit(1);
    });
  }
});
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0 && !smoke) createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin' || smoke) app.quit(); });
