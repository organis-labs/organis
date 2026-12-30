const { dialog, ipcMain } = require('electron');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

exports.createAgentController = async ({ app, trustedSender, getWindow, smokeExecutable }) => {
  const location = app.isPackaged
    ? path.join(process.resourcesPath, 'runtime', 'src')
    : path.join(__dirname, '../../packages/runtime/src');
  const [codex, claude, { isAgentModelId }] = await Promise.all([
    import(pathToFileURL(path.join(location, 'codex.mjs')).href),
    import(pathToFileURL(path.join(location, 'claude.mjs')).href),
    import(pathToFileURL(path.join(location, 'agent-compatibility.mjs')).href)
  ]);
  let executable = smokeExecutable;
  let claudeExecutable = smokeExecutable;
  const models = { codex: undefined, claude: undefined };
  let pending;
  let abort;
  let closing = false;
  async function chooseExecutable(event, name) {
    if (!trustedSender(event) || closing) throw new Error('Connection request denied');
    if (pending) throw new Error('Wait for the current connection check to finish.');
    const result = await dialog.showOpenDialog(getWindow(), { title: `Select your ${name} executable`, properties: ['openFile'],
      ...(process.platform === 'win32' ? { filters: [{ name: `${name} executable`, extensions: ['exe'] }] } : {}) });
    return result.canceled ? null : result.filePaths[0];
  }
  ipcMain.handle('agents:chooseCodex', async event => {
    const selected = await chooseExecutable(event, 'Codex');
    if (selected) executable = selected;
    return selected;
  });
  ipcMain.handle('agents:chooseClaude', async event => {
    const selected = await chooseExecutable(event, 'Claude');
    if (selected) claudeExecutable = selected;
    return selected;
  });
  ipcMain.handle('agents:setModel', (event, agent, model) => {
    if (!trustedSender(event) || closing) throw new Error('Connection request denied.');
    if (!Object.hasOwn(models, agent) || (model !== '' && !isAgentModelId(model))) throw new Error('Invalid model ID.');
    models[agent] = model || undefined;
  });
  const operations = {
    codexUsage: signal => codex.checkCodex({ executable, profile: 'desktop', signal, includeUsage:true })
      .then(result=>result.ok ? result.usage ?? null : null),
    checkCodex: signal => codex.checkCodex({ executable, profile: 'desktop', signal }),
    loginCodex: signal => codex.loginCodex({ executable, profile: 'desktop', signal }),
    checkClaude: signal => claude.checkClaude({ executable: claudeExecutable, profile: 'desktop', signal }),
    claudeTerminal: signal => claude.claudeTerminalInstructions({ executable: claudeExecutable, profile: 'desktop', signal })
  };
  for (const [action, run] of Object.entries(operations)) {
    ipcMain.handle(`agents:${action}`, event => {
      if (!trustedSender(event) || closing) throw new Error('Connection request denied');
      if (pending) throw new Error('Wait for the current agent connection operation to finish.');
      abort = new AbortController();
      pending = run(abort.signal).finally(() => { pending = null; });
      return pending;
    });
  }
  ipcMain.handle('agents:cancelLogin', event => {
    if (!trustedSender(event) || closing) throw new Error('Connection request denied');
    abort?.abort();
  });
  return {
    getExecutable: () => executable,
    getClaudeExecutable: () => claudeExecutable,
    getCodexModel: () => models.codex,
    getClaudeModel: () => models.claude,
    close: async () => { closing = true; abort?.abort(); await pending; }
  };
};
