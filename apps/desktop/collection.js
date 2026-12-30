(() => {
  const api=window.organisCollection;
  const text=document.getElementById('collection-status');
  const stop=document.getElementById('stop-collection');
  if (!api) return;
  let version=0;
  async function refresh(action=api.status) {
    const request=++version;
    let state;
    try {state=await action();} catch {state='unknown';}
    if (request!==version) return;
    text.textContent=state==='off'?'Collection off':state==='active'?'Local collection active':
      state==='stopping'?'Stopping collection…':'Collection status unavailable';
    stop.hidden=state==='off';
    stop.disabled=state==='stopping';
  }
  stop.addEventListener('click',()=>refresh(api.stop));
  api.onChange(()=>refresh());
  refresh();
})();
