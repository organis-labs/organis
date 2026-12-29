import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { previewPersonalInventory } from '../packages/runtime/src/inventory.mjs';

const script = readFileSync(new URL('../apps/desktop/inventory.js', import.meta.url), 'utf8');

function renderer(preview = previewPersonalInventory) {
  const nodes = new Map();
  const createElement = () => ({
    children: [], append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(type, callback) { this[type] = callback; }
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, createElement());
    return nodes.get(id);
  };
  vm.runInNewContext(script, {
    window: { organisInventory: { preview } },
    document: { querySelector: get, createElement }, TextDecoder
  });
  return {
    load(content) {
      const input = get('#inventory-file');
      input.files = [new File([content], 'example.json')];
      return input.change();
    },
    list: get('#inventory-list'), status: get('#inventory-status'),
    clear: get('#inventory-clear'), settings: get('#settings')
  };
}

const sample = JSON.stringify({ realmId: 'personal', hosts: [
  { realmId: 'personal', deviceId: 'demo', role: 'execution-only', label: '<b>example</b>' }
] });

test('inventory shows an inert label, execution-only model state and separate permissions', async () => {
  const ui = renderer();
  await ui.load(sample);
  assert.equal(ui.status.textContent, '1 personal device');
  const [label, details] = ui.list.children[0].children;
  assert.equal(label.textContent, '<b>example</b>');
  assert.deepEqual(details.children.map(node => node.textContent), [
    'Device ID', 'demo', 'Role', 'execution-only', 'Tools', 'None listed',
    'Models', 'Not required', 'Skills', 'None listed', 'Permissions', 'None granted'
  ]);
  await ui.load(sample.replace('personal', 'company'));
  assert.equal(ui.list.children.length, 0);
  assert.match(ui.status.textContent, /Cannot preview/);
  await ui.load(sample);
  ui.clear.click();
  assert.equal(ui.list.children.length, 0);
});

test('inventory bounds reads and discards responses after Settings closes', async () => {
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let calls = 0;
  const ui = renderer(() => { calls++; started.resolve(); return pending.promise; });
  await ui.load('x'.repeat(256 * 1024 + 1));
  await ui.load(new Uint8Array([255]));
  assert.equal(calls, 0);
  const load = ui.load(sample);
  await started.promise;
  ui.settings.close();
  pending.resolve(previewPersonalInventory(sample));
  await load;
  assert.equal(ui.list.children.length, 0);
  assert.equal(ui.status.textContent, 'No inventory selected.');
});
