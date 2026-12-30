// One main-process owner. The renderer may interrupt but cannot supply a
// source, ask for a grant, or see any identifier or transcript metadata.
function collectionSession({ipcMain,trustedSender}) {
  let active=null;
  const status=()=>active ? (active.stopping?'stopping':'active') : 'off';
  function notify(window) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send('collection:changed');
  }
  function stop(window) {
    if (active && !active.stopping && (!window || active.window===window)) {
      active.stopping=true;
      active.writer.close();
      notify(active.window);
    }
    return status();
  }
  for (const [channel,action] of [['status',status],['stop',()=>stop()]]) {
    ipcMain.handle('collection:'+channel,(event,...args)=>{
      if (!trustedSender(event) || args.length || (active && active.window.webContents!==event.sender))
        throw new Error('Collection request denied');
      return action();
    });
  }
  async function run(window,writer,input,options) {
    if (active || window.isDestroyed()) {
      if (active?.writer!==writer) writer.close();
      throw new Error('Collection unavailable');
    }
    active={window,writer,stopping:false};
    try {
      notify(window);
      for await (const result of writer.watch(input,options)) {
        if (active.stopping || result.malformed) break;
      }
    } finally {
      writer.close();
      active=null;
      notify(window);
    }
  }
  return Object.freeze({run,stop,status});
}
module.exports={collectionSession};
