import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = readFileSync(new URL('../apps/desktop/projects.js', import.meta.url), 'utf8');

async function renderer(task) {
  const nodes = new Map();
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, {
      children: [], value: '', selectedOptions: [{ textContent: 'example' }],
      add() {}, replaceChildren() { this.children = []; },
      append(...items) { this.children.push(...items); },
      addEventListener(type, callback) { this[type] = callback; },
      parentElement: { removeAttribute() {}, toggleAttribute() {} }
    });
    return nodes.get(id);
  }
  vm.runInNewContext(script, {
    document: { querySelector: get, querySelectorAll: () => [], createElement: () => ({}) },
    Option: function Option() {},
    window: { organisProjects: {
      task, list: async () => [],
      preview: async id => ({ requested: {}, paths: id === 'rules' ? [{}] : [],
        project: { status: id === 'offline' ? 'missing' : 'available' } })
    } }
  });
  await setImmediate();
  return {
    async select(id) {
      get('#saved-project').value = id;
      await get('#saved-project').change();
    },
    button: get('#view-task'), details: get('#task-details'), status: get('#task-status')
  };
}

const result = {
  checkout: { path: '/example', branch: 'main', commit: 'abc' },
  handoff: { current: { state: 'v1', goal: '<script>test</script>' } },
  comparison: 'different-commit'
};

test('desktop previews only on explicit selection, shows conflicts as text and clears notes', async () => {
  const ids = [];
  const ui = await renderer(async id => { ids.push(id); return result; });
  assert.ok(ui.button.disabled);
  await ui.select('offline');
  assert.ok(ui.button.disabled);
  await ui.select('example');
  assert.deepEqual(ids, []);
  await ui.button.click();
  assert.deepEqual(ids, ['example']);
  assert.match(ui.status.textContent, /Commits differ/);
  assert.ok(ui.details.children.some(item => item.textContent === '<script>test</script>'));
  await ui.button.click();
  assert.equal(ui.details.children.length, 0);
  assert.ok(ui.details.hidden);
});

test('desktop discards stale previews and blocks additional context rules', async () => {
  const pending = Promise.withResolvers();
  const ui = await renderer(() => pending.promise);
  await ui.select('example');
  const read = ui.button.click();
  await ui.select('rules');
  pending.resolve(result);
  await read;
  assert.ok(ui.button.disabled && ui.details.hidden);
  assert.match(ui.status.textContent, /additional path rules/);
});

test('desktop keeps missing local notes distinct from read failures', async () => {
  const ui = await renderer(async id => {
    if (id === 'error') throw new Error('private path');
    return { ...result, comparison: 'unknown', handoff: { state: 'missing' } };
  });
  await ui.select('empty');
  await ui.button.click();
  assert.ok(ui.details.children.some(item => /No saved task/.test(item.textContent)));
  await ui.select('error');
  await ui.button.click();
  assert.match(ui.status.textContent, /preview unavailable/);
  assert.doesNotMatch(ui.status.textContent, /private path/);
  assert.ok(ui.details.hidden);
});

test('linked project history is displayed as text and cleared on checkout change', async () => {
  const ui = await renderer(async () => ({...result,history:{
    binding:{logicalProjectId:'project-id',checkoutId:'checkout-id'},
    tasks:[{taskId:'one',title:'<b>Title</b>'}],edges:[{from:'one',to:'two',kind:'parent'}]
  }}));
  await ui.select('example');
  await ui.button.click();
  const values = ui.details.children.map(item=>item.textContent);
  for (const value of ['project-id','checkout-id','<b>Title</b>','one → two']) assert.ok(values.includes(value));
  await ui.select('offline');
  assert.equal(ui.details.children.length,0);
});
