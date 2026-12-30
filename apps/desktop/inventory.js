(() => {
  const input = document.querySelector('#inventory-file');
  const status = document.querySelector('#inventory-status');
  const list = document.querySelector('#inventory-list');
  const clear = document.querySelector('#inventory-clear');
  const limit = 256 * 1024;
  let generation = 0;

  function reset() {
    generation++;
    input.value = '';
    clear.disabled = true;
    list.replaceChildren();
    status.textContent = 'No inventory selected.';
  }

  function element(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }

  function card(device) {
    const item = document.createElement('li');
    const details = document.createElement('dl');
    const field = (name, value) => details.append(element('dt', name), element('dd', value));
    field('Device ID', device.deviceId);
    field('Role', device.role);
    field('Tools', device.tools.join(', ') || 'None listed');
    field('Models', device.models.join(', ') || (device.role === 'execution-only' ? 'Not required' : 'None listed'));
    field('Skills', device.skills.join(', ') || 'None listed');
    field('Permissions', 'None granted');
    item.append(element('h3', device.label), details);
    return item;
  }

  input.addEventListener('change', async () => {
    const file = input.files[0];
    reset();
    if (!file) return;
    const request = generation;
    clear.disabled = false;
    status.textContent = 'Reading personal inventory…';
    try {
      if (file.size > limit || !/\.json$/i.test(file.name)) throw new Error();
      const bytes = await file.slice(0, limit + 1).arrayBuffer();
      if (request !== generation) return;
      if (bytes.byteLength > limit) throw new Error();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const devices = await window.organisInventory.preview(text);
      if (request !== generation) return;
      list.replaceChildren(...devices.map(card));
      status.textContent = devices.length === 1 ? '1 personal device' : devices.length + ' personal devices';
    } catch {
      if (request === generation) status.textContent = 'Cannot preview this file. Use a personal-only inventory JSON with a personal realm on every record.';
    }
  });
  clear.addEventListener('click', reset);
  document.querySelector('#settings').addEventListener('close', reset);
})();
