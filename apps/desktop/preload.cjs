// @ts-check
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('organisCollection', Object.freeze({
  status: () => ipcRenderer.invoke('collection:status'),
  stop: () => ipcRenderer.invoke('collection:stop'),
  /** @param {() => void} listener */
  onChange: listener => {
    if (typeof listener === 'function') ipcRenderer.on('collection:changed', () => listener());
  }
}));

contextBridge.exposeInMainWorld('organisAgents', Object.freeze({
  /** @param {'codex' | 'claude'} agent @param {string} model */
  setModel: (agent, model) => ipcRenderer.invoke('agents:setModel', agent, model),
  chooseCodex: () => ipcRenderer.invoke('agents:chooseCodex'),
  chooseClaude: () => ipcRenderer.invoke('agents:chooseClaude'),
  checkClaude: () => ipcRenderer.invoke('agents:checkClaude'),
  claudeTerminal: () => ipcRenderer.invoke('agents:claudeTerminal'),
  codexUsage: () => ipcRenderer.invoke('agents:codexUsage'),
  checkCodex: () => ipcRenderer.invoke('agents:checkCodex'),
  loginCodex: () => ipcRenderer.invoke('agents:loginCodex'),
  cancelLogin: () => ipcRenderer.invoke('agents:cancelLogin')
}));

// Electron's dynamic IPC boundary is narrowed to the shared channel contract.
const invoke = /** @type {import('./ipc-types.mjs').InvokeRuntime} */ (ipcRenderer.invoke.bind(ipcRenderer));

/** @type {import('./ipc-types.mjs').ExecutionIpc} */
const execution = {
  chooseWorkspace: () => invoke('execution:chooseWorkspace'),
  list: () => invoke('execution:list'),
  start: options => invoke('execution:start', options),
  startCodex: options => invoke('execution:startCodex', options),
  codexResult: id => invoke('execution:codexResult', id),
  startFileChange: options => invoke('execution:startFileChange', options),
  approveFileChange: id => invoke('execution:approveFileChange', id),
  discardFileChange: () => invoke('execution:discardFileChange'),
  events: (id, after = 0) => invoke('execution:events', id, after),
  cancel: options => invoke('execution:cancel', options),
  reconcile: () => invoke('execution:reconcile')
};
contextBridge.exposeInMainWorld('organisExecution', Object.freeze(execution));

/** @type {import('./ipc-types.mjs').CollaborationIpc} */
const collaboration = {
  listRooms: () => invoke('collaboration:listRooms'),
  createRoom: name => invoke('collaboration:createRoom', name),
  openRoom: id => invoke('collaboration:openRoom', id),
  addParticipant: (id, provider) => invoke('collaboration:addParticipant', id, provider),
  prepare: input => invoke('collaboration:prepare', input),
  status: () => invoke('collaboration:status'),
  plan: (id, attempt) => invoke('collaboration:plan', id, attempt),
  propose: (id, attempt) => invoke('collaboration:propose', id, attempt),
  apply: (id, attempt) => invoke('collaboration:apply', id, attempt),
  review: (id, attempt) => invoke('collaboration:review', id, attempt),
  revise: (id, attempt) => invoke('collaboration:revise', id, attempt),
  cancel: (id, attempt) => invoke('collaboration:cancel', id, attempt),
  recordTest: input => invoke('collaboration:recordTest', input),
  dismiss: (id, attempt) => invoke('collaboration:dismiss', id, attempt)
};
contextBridge.exposeInMainWorld('organisCollaboration', Object.freeze(collaboration));

contextBridge.exposeInMainWorld('organisUpdates', Object.freeze({
  status: () => ipcRenderer.invoke('updates:status'),
  check: () => ipcRenderer.invoke('updates:check'),
  install: () => ipcRenderer.invoke('updates:install'),
  /** @param {(state: unknown) => void} callback */
  subscribe: callback => {
    if (typeof callback !== 'function') throw new TypeError('Expected a callback');
    /** @type {(_event: Electron.IpcRendererEvent, state: unknown) => void} */
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('updates:state', listener);
    return () => ipcRenderer.removeListener('updates:state', listener);
  }
}));

contextBridge.exposeInMainWorld('organisInventory', Object.freeze({
  /** @param {string} text */
  preview: text => ipcRenderer.invoke('inventory:preview', text)
}));

contextBridge.exposeInMainWorld('organisProjects', Object.freeze({
  /** @param {()=>void} callback */
  onConceal: callback => { ipcRenderer.on('projects:conceal',()=>callback()); },
  list: () => ipcRenderer.invoke('projects:list'),
  /** @param {string} id
   * @param {string} query */
  sessions: (id,query) => ipcRenderer.invoke('projects:sessions',{id,query}),
  /** @param {string} id */
  sessionStamp: id => ipcRenderer.invoke('projects:sessionStamp',id),
  /** @param {string} id */
  recallStamp: id => ipcRenderer.invoke('projects:recallStamp',id),
  /** @param {string} id
   * @param {string} taskId
   * @param {string} stamp */
  lineage: (id,taskId,stamp) => ipcRenderer.invoke('projects:lineage',{id,taskId,stamp}),
  /** @param {string} id
   * @param {string} taskId
   * @param {string} host
   * @param {string} provider
   * @param {string} stamp */
  resumeCheck: (id,taskId,host,provider,stamp) =>
    ipcRenderer.invoke('projects:resumeCheck',{id,taskId,host,provider,stamp}),
  /** @param {string} id
   * @param {string} taskId
   * @param {string} query
   * @param {string} stamp
   * @param {{taskId:string,eventId:string}} [open]
   * @param {string[]} [dismissed]
   * @param {number} [candidatePage] */
  recall: (id,taskId,query,stamp,open,dismissed,candidatePage) => ipcRenderer.invoke('projects:recall',{id,taskId,query,stamp,open,dismissed,candidatePage}),
  /** @param {string} id */
  alerts: id => ipcRenderer.invoke('projects:alerts', id),
  /** @param {string} id
   * @param {string} ticket */
  openAlert: (id,ticket) => ipcRenderer.invoke('projects:openAlert', {id,ticket}),
  /** @param {string} id */
  devices: id => ipcRenderer.invoke('projects:devices', id),
  /** @param {string} id */
  task: id => ipcRenderer.invoke('projects:task', id),
  /** @param {{id:string, checkoutId:string, requestId:string, title:string,
   * reviews:Array<{taskId:string,eventId:string,latestEventId:string}>,
   * decision:string, rationale:string, next:string}} request */
  mergeDecisions: request => ipcRenderer.invoke('projects:mergeDecisions',request),
  /** @param {{id:string, checkoutId:string, taskId:string, eventId:string,
   * latestEventId:string, requestId:string, title:string}} request */
  forkDecision: request => ipcRenderer.invoke('projects:forkDecision',request),
  /** @param {string} id
   * @param {string} checkoutId
   * @param {string} taskId
   * @param {string} eventId */
  decisionEvidence: (id,checkoutId,taskId,eventId) =>
    ipcRenderer.invoke('projects:decisionEvidence',{id,checkoutId,taskId,eventId}),
  /** @param {string} id
   * @param {string} folder
   * @param {string} taskId
   * @param {string} eventId
   * @param {string} stamp */
  folderEvidence: (id,folder,taskId,eventId,stamp) =>
    ipcRenderer.invoke('projects:folderEvidence', {id,folder,taskId,eventId,stamp}),
  /** @param {string} id
   * @param {string} folder */
  folderStamp: (id,folder) => ipcRenderer.invoke('projects:folderStamp', {id,folder}),
  /** @param {string} id
   * @param {string} folder */
  brief: (id,folder) => ipcRenderer.invoke('projects:brief', {id,folder}),
  /** @param {string} id */
  preview: id => ipcRenderer.invoke('projects:preview', id),
  /** @param {{kind: 'project' | 'file' | 'directory', projectId: string}} input */
  pick: input => ipcRenderer.invoke('projects:pick', input),
  /** @param {{token: string, access: 'read' | 'write' | 'deny'}} input */
  save: input => ipcRenderer.invoke('projects:save', input),
  /** @param {{projectId: string, pathId: string}} input */
  removePath: input => ipcRenderer.invoke('projects:removePath', input),
  /** @param {string} id */
  removeProject: id => ipcRenderer.invoke('projects:removeProject', id)
}));
