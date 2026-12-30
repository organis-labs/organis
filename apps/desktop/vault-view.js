// Renderer-only display. A new snapshot replaces every previously visible value.
function renderVault(root, state) {
  const document = root.ownerDocument;
  const label = document.createElement('h2');
  label.textContent = state.locked ? 'Vault locked' : 'Local search';
  root.replaceChildren(label);
  if (state.locked) return;
  if (state.operations) {
    const {approvals,searchMs,upload,recovery,missingRestores}=state.operations;
    const elapsed=ms=>ms===null?'not measured':ms+' ms';
    const attempt=row=>!row?'not observed':row.status==='pending'?'pending':
      (row.status==='missing'?'missing backup object':row.status)+' ('+elapsed(row.durationMs)+')';
    const status=document.createElement('aside');
    status.setAttribute('aria-label','Local vault activity');
    for (const line of [
      'Last completed search: '+elapsed(searchMs),
      'Authentication: '+approvals.approved+' approved, '+approvals.cancelled+' cancelled, '+
        approvals.denied+' denied, '+approvals.unavailable+' unavailable',
      'Latest upload: '+attempt(upload),
      'Wait before this upload: '+elapsed(upload?.queueMs??null),
      'Latest restore: '+attempt(recovery),
      'Restore attempts with missing data: '+missingRestores
    ]) {
      const item=document.createElement('p');
      item.textContent=line;
      status.append(item);
    }
    root.append(status);
  }
  const query = document.createElement('p');
  query.textContent = state.query;
  root.append(query);
  for (const hit of state.results) {
    const row = document.createElement('article');
    const title = document.createElement('h3');
    title.textContent = hit.title;
    const snippet = document.createElement('p');
    snippet.textContent = hit.snippet;
    row.append(title,snippet);
    root.append(row);
  }
}
