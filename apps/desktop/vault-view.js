// Renderer-only display. A new snapshot replaces every previously visible value.
function renderVault(root, state) {
  const document = root.ownerDocument;
  const label = document.createElement('h2');
  label.textContent = state.locked ? 'Vault locked' : 'Local search';
  root.replaceChildren(label);
  if (state.locked) return;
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
