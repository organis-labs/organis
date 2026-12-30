const { dialog, ipcMain } = require('electron');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');

exports.registerProjectHandlers = ({ app, trustedSender, getWindow, stateDir, smokeWorkspace,
  powerMonitor=require('electron').powerMonitor }) => {
  const conceal=()=>{
    const win=getWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('projects:conceal');
  };
  const events=['lock-screen','suspend','user-did-resign-active'];
  for (const event of events) powerMonitor.on(event,conceal);
  app.once('will-quit',()=>{ for (const event of events) powerMonitor.removeListener(event,conceal); });
  const location = app.isPackaged
    ? path.join(process.resourcesPath, 'runtime', 'src', 'projects.mjs')
    : path.join(__dirname, '../../packages/runtime/src/projects.mjs');
  ipcMain.handle('inventory:preview', async (event, text) => {
    if (!trustedSender(event)) throw new Error('Inventory request denied.');
    const moduleUrl = pathToFileURL(path.join(path.dirname(location), 'inventory.mjs'));
    const { previewPersonalInventory } = await import(moduleUrl.href);
    try { return previewPersonalInventory(text); }
    catch { throw new Error('Invalid personal inventory.'); }
  });
  let pending;
  const actions = {
    list: registry => registry.list(),
    sessions: (registry,{id,query}) => {
      if (typeof id!=='string' || typeof query!=='string' || query.length>256) throw new Error('Invalid search.');
      return registry.projectTasks(id,'sessionPage',[query]);
    },
    sessionStamp: (registry,id) => registry.projectTasks(id,'sessionStamp'),
    preview: (registry, id) => registry.preview(id),
    alerts: (registry, id) => registry.projectAlerts(id),
    openAlert: (registry, {id,ticket}) => {
      if (typeof ticket!=='string') throw new Error('Invalid notification.');
      return registry.projectAlerts(id,ticket);
    },
    devices: (registry, id) => registry.realmDevices(id),
    lineage: async (registry,{id,taskId,stamp})=>{
      if (typeof id!=='string' || typeof taskId!=='string' || !stamp ||
          stamp!==await registry.projectTasks(id,'recallStamp')) throw new Error('Refresh folder history.');
      const result=await registry.projectTasks(id,'lineage',[taskId]);
      if (stamp!==await registry.projectTasks(id,'recallStamp')) throw new Error('Refresh folder history.');
      return result;
    },
    resumeCheck: async (registry,{id,taskId,host,provider,stamp})=>{
      if (!stamp || typeof host!=='string' || host.length>36 || typeof taskId!=='string' ||
          !['codex','claude'].includes(provider) || stamp!==await registry.projectTasks(id,'recallStamp'))
        throw new Error('Refresh the project and check the target.');
      const {resumePreview,withGuidance}=await import(pathToFileURL(path.join(path.dirname(location),'resume-preview.mjs')).href);
      const {history,checkout}=await registry.taskPreview(id,{resumeTaskId:taskId});
      if (!history || stamp!==await registry.projectTasks(id,'recallStamp')) throw new Error('Checkout changed.');
      const here=history.binding.hostId;
      const report=resumePreview(history,taskId,host || here,provider,checkout);
      return {...withGuidance(report),local:!host || host===here};
    },
    recallStamp: (registry,id) => registry.projectTasks(id,'recallStamp'),
    folderStamp: (registry,{id,folder}) => registry.folderStamp(id,folder),
    brief: (registry,{id,folder}) => registry.reviewFolder(id,folder),
    recall: async (registry,{id,taskId,query,stamp,open,dismissed=[],candidatePage=1}) => {
      if (!Array.isArray(dismissed) || dismissed.length>256 ||
          !Array.from(dismissed).every(key=>typeof key==='string' &&
            /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key)))
        throw new Error('Invalid hidden result selection.');
      if (typeof query!=='string' || !query.trim() || query.length>256 || !query.isWellFormed() ||
          typeof taskId!=='string' || !stamp || stamp!==await registry.projectTasks(id,'recallStamp'))
        throw new Error('Refresh folder history.');
      const {recallPreview,validRecallPage}=await import(pathToFileURL(path.join(path.dirname(location),'recall.mjs')).href);
      if (!validRecallPage(true,candidatePage)) throw new Error('Invalid candidate page.');
      const {binding,candidates,relatedTasks}=await registry.projectTasks(id,'recall',
        [taskId,[],query,dismissed,false,candidatePage]);
      const controller=new AbortController();
      let rows=[];
      const preview=recallPreview({...binding,signal:controller.signal,readers:{summary:()=>candidates},
        countTokens:Buffer.byteLength,render:items=>{rows=items;}});
      try {
        for (const key of dismissed) preview.dismiss(key);
        await preview.search({query,automatic:true,relatedTasks,budget:8192,matchAll:true});
        if (stamp!==await registry.projectTasks(id,'recallStamp')) throw new Error('Checkout changed.');
        if (open===undefined) return rows;
        const selected=rows.find(row=>row.eventId===open?.eventId && row.taskId===open?.taskId);
        if (!selected) throw new Error('Refresh the search before opening evidence.');
        const saved=await registry.projectTasks(id,'evidence',[selected.taskId,selected.eventId]);
        if (stamp!==await registry.projectTasks(id,'recallStamp')) throw new Error('Checkout changed.');
        const {goal,decision,rationale,unresolved,status,verification}=saved;
        return {goal,decision,rationale,unresolved,status,check:verification.result};
      } finally { controller.abort(); }
    },
    folderEvidence: (registry, {id,folder,taskId,eventId,stamp}) =>
      registry.reviewFolder(id,folder,{folder,taskId,eventId,stamp}),
    task: async (registry, id) => {
      const preview=await registry.taskPreview(id);
      for (const entry of preview.history?.memory ?? []) {
        entry.decisions=entry.decisions.map(({decision,eventIds})=>({decision:decision.slice(0,64),eventIds}));
        if (entry.latest?.verification) entry.latest.verification={result:entry.latest.verification.result};
      }
      return preview;
    },
    mergeDecisions: (registry,{id,checkoutId,reviews,decision,rationale,requestId,title,next}) =>
      registry.projectTasks(id,'mergeDecisions',[checkoutId,{reviews,decision,rationale,requestId,title,next}]),
    forkDecision: (registry,{id,checkoutId,taskId,eventId,latestEventId,requestId,title}) =>
      registry.projectTasks(id,'forkDecision',[checkoutId,taskId,eventId,latestEventId,requestId,title]),
    decisionEvidence: (registry,{id,checkoutId,taskId,eventId}) =>
      registry.projectTasks(id,'decisionEvidence',[checkoutId,taskId,eventId]),
    pick: async (registry, { kind, projectId }) => {
      pending = undefined;
      if (!['project', 'file', 'directory'].includes(kind)) throw new Error('Invalid target kind.');
      const result = smokeWorkspace
        ? { canceled: false, filePaths: [kind === 'file' ? path.join(smokeWorkspace, 'context.txt') : smokeWorkspace] }
        : await dialog.showOpenDialog(getWindow(), {
          title: kind === 'project' ? 'Select a project directory' : 'Select a context path',
          properties: [kind === 'file' ? 'openFile' : 'openDirectory']
        });
      if (result.canceled) return null;
      const target = await registry.inspectPath(result.filePaths[0]);
      const token = randomUUID();
      pending = { token, target, projectId, kind };
      return { token, path: target.path, kind: target.kind };
    },
    save: (registry, { token, access }) => {
      if (!pending || pending.token !== token) throw new Error('Choose a path again.');
      const { target, projectId, kind } = pending;
      pending = undefined;
      return kind === 'project' ? registry.addProject(target.path, target)
        : registry.setPath(projectId, target.path, access, target);
    },
    removePath: (registry, { projectId, pathId }) => registry.removePath(projectId, pathId),
    removeProject: (registry, id) => registry.removeProject(id)
  };
  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle(`projects:${name}`, async (event, input) => {
      if (!trustedSender(event)) throw new Error('Project request denied.');
      const { ProjectRegistry } = await import(pathToFileURL(location).href);
      const registry = new ProjectRegistry(stateDir, { busyTimeoutMs: 250 });
      try { return await action(registry, input); }
      finally { registry.close(); }
    });
  }
};
