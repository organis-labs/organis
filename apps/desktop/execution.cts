import type { App, BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { LocalRuntime } from '../../packages/runtime/src/execution.mjs';
import type { CollaborationIpc, ExecutionIpc, IpcHandlers } from './ipc-types.mjs';

const { dialog, ipcMain }: typeof import('electron') = require('electron');
const { pathToFileURL }: typeof import('node:url') = require('node:url');
const path: typeof import('node:path') = require('node:path');
const { createFileChangeController }: typeof import('./file-change.cjs') = require('./file-change.cjs');

interface ExecutionControllerOptions {
  app: App;
  trustedSender: (event: IpcMainInvokeEvent) => boolean;
  getWindow: () => BrowserWindow;
  stateDir?: string;
  smokeWorkspace?: string;
  getCodexExecutable: () => string | undefined;
  getClaudeExecutable: () => string | undefined;
  getCodexModel: () => string | undefined;
  getClaudeModel: () => string | undefined;
}

async function createExecutionController({
  app, trustedSender, getWindow, stateDir, smokeWorkspace, getCodexExecutable, getClaudeExecutable,
  getCodexModel, getClaudeModel
}: ExecutionControllerOptions) {
  const location = app.isPackaged
    ? path.join(process.resourcesPath, 'runtime', 'src', 'execution.mjs')
    : path.join(__dirname, '../../packages/runtime/src/execution.mjs');
  let runtime: LocalRuntime;
  let fileChange: ReturnType<typeof createFileChangeController>;
  let collaboration: (IpcHandlers<CollaborationIpc> & { busy(): boolean; close(): Promise<void> }) | undefined;
  let standaloneStarts = 0;
  let unavailable: Error | undefined;
  let collaborationUnavailable: Error | undefined;
  try {
    const { LocalRuntime } = await import(pathToFileURL(location).href) as typeof import('../../packages/runtime/src/execution.mjs');
    runtime = new LocalRuntime({ stateDir, busyTimeoutMs: 250 });
    fileChange = createFileChangeController({ runtime, dialog, getWindow, getCodexExecutable, getCodexModel });
    try {
      const here = (name: string) => pathToFileURL(path.join(path.dirname(location), name)).href;
      const [{ createCollaboration, openCollaborationJournal }, { runClaudeTask }] = await Promise.all([
        import(here('collaboration.mts')) as Promise<typeof import('../../packages/runtime/src/collaboration.mts')>,
        import(here('claude.mjs')) as Promise<typeof import('../../packages/runtime/src/claude.mjs')>
      ]);
      collaboration = createCollaboration({
        journal: openCollaborationJournal(stateDir ?? app.getPath('userData')),
        selectFile: async () => {
          if (standaloneStarts || runtime.listRuns().some(run =>
            run.mode === 'codex-read-only' && (!['completed', 'failed', 'cancelled', 'interrupted'].includes(run.state) || run.ownershipRetained))) {
            throw new Error('Finish or cancel the current Codex run first.');
          }
          const result = await dialog.showOpenDialog(getWindow(), {
            title: 'Select one existing text file in the project root', properties: ['openFile']
          });
          return result.canceled ? null : result.filePaths[0];
        },
        inspect: (projectId, target) => runtime.inspectCodexFileChangeTarget(projectId, target),
        claude: options =>
          runClaudeTask({ ...options, executable: getClaudeExecutable(), model: getClaudeModel() }),
        fileChange,
        verifyCodexTermination: async (id, commandId) => {
          if (!id) return false;
          await runtime.reconcile();
          const run = runtime.listRuns().find(run => run.id === id || run.commandId === commandId);
          if (!run) return true;
          return ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.state) && !run.ownershipRetained;
        }
      });
    } catch {
      collaborationUnavailable = new Error('Local collaboration is unavailable. Check the saved collaboration state or update Organis.');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    unavailable = new Error(`Local execution is unavailable: ${message}. Your saved data was not reset. Check for an application update or repair the state directory.`);
  }
  const standalone = <Args extends unknown[], Result>(action: (...args: Args) => Result | Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      if (collaboration?.busy()) throw new Error('Finish or cancel the current collaboration first.');
      standaloneStarts++;
      try { return await action(...args); }
      finally { standaloneStarts--; }
    };
  let workspace: string | undefined;
  const actions: IpcHandlers<ExecutionIpc> = {
    chooseWorkspace: async () => {
      if (smokeWorkspace) workspace = smokeWorkspace;
      else {
        const result = await dialog.showOpenDialog(getWindow(), { title: 'Select a trusted workspace', properties: ['openDirectory'] });
        if (!result.canceled) workspace = result.filePaths[0];
      }
      return workspace ?? null;
    },
    list: () => runtime.listRuns().slice(0, 50),
    start: standalone(async options => {
      if (!workspace) throw new Error('Select a workspace first.');
      if (!options || !['complete', 'fail', 'wait'].includes(options.mode)
          || typeof options.commandId !== 'string') throw new Error('Invalid fixture request.');
      return runtime.startFixture({ workspace, mode: options.mode, commandId: options.commandId, scope: 'trusted-workspace' });
    }),
    startCodex: standalone(async options => {
      if (!options || typeof options.projectId !== 'string' || typeof options.commandId !== 'string') {
        throw new Error('Select a registered project and enter a prompt.');
      }
      const { run: accepted } = await runtime.startCodex({
        projectId: options.projectId, prompt: options.prompt, commandId: options.commandId,
        executable: getCodexExecutable(), model: getCodexModel(), profile: 'desktop'
      });
      return accepted;
    }),
    codexResult: id => {
      const run = runtime.getRun(id);
      if (run.mode !== 'codex-read-only') throw new Error('Select a Codex run.');
      const answer = run.state === 'completed' ? runtime.events(id).find(event => event.type === 'codex_answer')?.text : undefined;
      const approval = run.state === 'awaiting_approval' ? runtime.pendingApproval(id) : null;
      return { state: run.state, answer, approval, errorCode: run.errorCode, ownershipRetained: run.ownershipRetained };
    },
    startFileChange: standalone(options => fileChange.start(options)),
    approveFileChange: standalone(id => fileChange.approve(id)),
    discardFileChange: standalone(() => fileChange.discard()),
    events: (id, after) => runtime.events(id, after),
    cancel: async options => {
      if (!options || typeof options.id !== 'string' || typeof options.commandId !== 'string') throw new Error('Invalid cancellation.');
      return runtime.cancel(options.id, { commandId: options.commandId });
    },
    reconcile: () => runtime.reconcile()
  };
  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle(`execution:${name}`, (event, ...args) => {
      if (!trustedSender(event)) throw new Error('Execution request denied');
      if (unavailable) throw unavailable;
      return Reflect.apply(action, undefined, args);
    });
  }
  const collaborationChannels = {
    listRooms: true, createRoom: true, openRoom: true, addParticipant: true,
    prepare: true, status: true, plan: true, propose: true, apply: true,
    review: true, revise: true, cancel: true, recordTest: true, dismiss: true
  } satisfies Record<keyof CollaborationIpc, true>;
  for (const name of Object.keys(collaborationChannels) as (keyof CollaborationIpc)[]) {
    ipcMain.handle(`collaboration:${name}`, (event, ...args) => {
      if (!trustedSender(event)) throw new Error('Collaboration request denied.');
      if (!collaboration) throw unavailable ?? collaborationUnavailable ?? new Error('Local collaboration is unavailable.');
      return Reflect.apply(collaboration[name], collaboration, args);
    });
  }
  return {
    cancelWindowActions: async () => {
      try {
        const status = await collaboration?.status();
        if (status && collaboration?.busy()) await collaboration.cancel(status.id, status.attempt);
        else await fileChange?.discard();
      } catch { /* State and any unverified result remain in the journal. */ }
    },
    close: async () => {
      try { await collaboration?.close(); } finally {
        try { await fileChange?.discard(); } finally { await runtime?.close(); }
      }
    }
  };
}

module.exports = { createExecutionController };
