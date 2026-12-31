import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = readFileSync(new URL('../apps/desktop/projects.js', import.meta.url), 'utf8');

async function renderer(task, devices, alerts, sessions, sessionStamp) {
  const nodes = new Map();
  let conceal;
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, {
      children: [], value: '', selectedOptions: [{ textContent: 'example' }],
      setAttribute(name,value) { this[name]=value; },
      add() {}, replaceChildren() { this.children = []; },
      append(...items) { this.children.push(...items); },
      addEventListener(type, callback) { this[type] = callback; },
      parentElement: { removeAttribute() {}, toggleAttribute() {} }
    });
    return nodes.get(id);
  }
  vm.runInNewContext(script, {
    setTimeout, clearTimeout,
    document: { querySelector: get, querySelectorAll: () => [], createElement: () => ({}) },
    Option: function Option() {},
    window: { organisProjects: {
      onConceal(fn){conceal=fn;},task, devices, alerts, sessions, sessionStamp, list: async () => [],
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
    conceal:()=>conceal(), tools:get('#workspace'), folder:get('#brief-path'),
    search: () => get('#session-search').submit({preventDefault(){}}),
    input:get('#session-query'), results:get('#session-results'), sessionStatus:get('#session-status'),
    alertButton: get('#view-alerts'), alerts: get('#alert-details'),
    deviceButton: get('#view-devices'), devices: get('#device-details'),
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

test('device snapshot is explicit, non-executable and discarded on selection change',async () => {
  const pending = Promise.withResolvers();
  let calls=0;
  const ui=await renderer(null,async () => {
    if (++calls === 2) return pending.promise;
    return {realmId:'r',controllerId:'controller',devices:[{
      deviceId:'d',generation:2,status:'ready',label:'<img>',role:'execution-only',lastSeen:null,
      tools:[],models:[],permissions:[],skills:[]}],tasks:[{deviceId:'d',taskId:'task',generation:1,
        state:'awaiting_approval',deviceStatus:'previous-enrollment',updatedAt:1234}]};
  });
  await ui.select('example');
  assert.equal(calls,0);
  await ui.deviceButton.click();
  const values=ui.devices.children.map(item=>item.textContent);
  assert.ok(values.includes('<img>') && values.includes('Last reported: awaiting_approval'));
  assert.ok(values.some(v=>v.includes('Previous enrollment') && v.includes(new Date(1234).toLocaleString())));
  assert.ok(values.every(v=>!v.includes('Device: ready')));
  await ui.deviceButton.click();
  const read=ui.deviceButton.click();
  await ui.select('offline');
  pending.resolve({realmId:'wrong',controllerId:'stale',devices:[],tasks:[]});
  await read;
  assert.equal(ui.devices.children.length,0);
  assert.equal(ui.devices.hidden,true);
});

test('inbox stays closed when an old project finishes loading after selection changed',async()=>{
  const pending=Promise.withResolvers();
  let calls=0;
  const ui=await renderer(null,null,async()=>{calls++;return pending.promise;});
  await ui.select('example');
  assert.equal(calls,0);
  ui.alertButton.click();
  assert.equal(calls,1);
  assert.equal(ui.alertButton['aria-expanded'],'true');
  await ui.select('rules');
  pending.resolve([{ticket:'stale',state:'completed',unread:false}]);
  await setImmediate();
  assert.equal(ui.alertButton.disabled,true);
  assert.equal(ui.alertButton['aria-expanded'],'false');
  assert.equal(ui.alerts.hidden,true);
  assert.equal(ui.alerts.children.length,0);
});

test('session search discards a late response on project switch or query edit',async()=>{
  for (const change of ['project','edit']) {
    const pending=Promise.withResolvers();
    let calls=0;
    const ui=await renderer(null,null,null,()=>{calls++;return pending.promise;},()=>{throw new Error('Unexpected verification');});
    await ui.select('example');
    assert.equal(calls,0);
    ui.input.value='old';
    const read=ui.search();
    assert.equal(calls,1);
    if (change==='project') {
      await ui.select('rules');
      assert.equal(ui.input.value,'');
      assert.ok(ui.input.disabled);
    } else {
      ui.input.value='new';
      ui.input.input();
    }
    pending.resolve({stamp:'old',rows:[{title:'private'}]});
    await read;
    assert.equal(ui.results.children.length,0);
    assert.ok(ui.results.hidden);
    assert.equal(ui.sessionStatus.textContent,'');
  }
});

test('session search clears the query before painting a superseded page',async()=>{
  const ui=await renderer(null,null,null,async()=>({stamp:'old',rows:[{title:'private'}]}),async()=>'new');
  await ui.select('example');
  ui.input.value='thread';
  await ui.search();
  assert.equal(ui.input.value,'');
  assert.ok(ui.results.hidden);
  assert.match(ui.sessionStatus.textContent,/cleared/);
});

test('open device view refreshes without reopening and forgets late replies after lock',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const late=Promise.withResolvers();
  let calls=0;
  const ui=await renderer(null,async()=>{
    if (++calls===3) return late.promise;
    return {realmId:'realm',controllerId:calls===1?'original':'updated',devices:[],tasks:[]};
  });
  await ui.select('example');
  await ui.deviceButton.click();
  const shown=()=>ui.devices.children.map(item=>item.textContent);
  assert.ok(shown().includes('original'));
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.ok(shown().includes('updated') && !shown().includes('original'));
  t.mock.timers.tick(2000);
  assert.equal(calls,3);
  ui.conceal();
  late.resolve({realmId:'realm',controllerId:'stale',devices:[],tasks:[]});
  await setImmediate();
  t.mock.timers.tick(60000);
  assert.deepEqual(shown(),[]);
  assert.equal(ui.devices.hidden,true);
  assert.equal(ui.deviceButton.disabled,false);
  assert.equal(calls,3);
});

test('a stalled device refresh clears previous details and stops polling',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0;
  const ui=await renderer(null,async()=>++calls===1?
    {realmId:'realm',controllerId:'old',devices:[],tasks:[]}:new Promise(()=>{}));
  await ui.select('example');
  await ui.deviceButton.click();
  t.mock.timers.tick(2000);
  t.mock.timers.tick(5000);
  assert.equal(ui.devices.hidden,true);
  assert.equal(ui.devices.children.length,0);
  assert.equal(ui.deviceButton.disabled,false);
  t.mock.timers.tick(60000);
  assert.equal(calls,2);
});

test('desktop separates incomplete Git coverage from visible changes',async ()=>{
  for (const [dirty,incompleteIndex,label] of [[false,true,'Not fully checked'],
    [true,true,'Changes detected'],[false,false,'No changes reported by Git']]) {
    const ui=await renderer(async()=>({...result,checkout:{...result.checkout,dirty,incompleteIndex}}));
    await ui.select('example');
    await ui.button.click();
    assert.equal(ui.status.textContent.includes('Check index flags'),incompleteIndex);
    assert.ok(ui.details.children.some(item=>item.textContent===label));
  }
});

test('closing project tools or locking drops delayed history and updates without disabling a new read', async () => {
  for (const action of ['close', 'lock']) {
    const history = Promise.withResolvers(), alerts = Promise.withResolvers();
    const ui = await renderer(() => history.promise, undefined, () => alerts.promise);
    await ui.select('example');
    ui.folder.value = 'src';
    ui.input.value = 'fixture';
    const reading = ui.button.click();
    ui.alertButton.click();
    ui.tools.open = true;
    ui.tools.toggle();
    assert.equal(ui.folder.value, 'src');
    ui.tools.open = false;
    if (action === 'close') ui.tools.toggle();
    else ui.conceal();
    history.resolve(result);
    alerts.resolve([{ticket:'stale',state:'completed',unread:false}]);
    await reading;
    await setImmediate();
    assert.equal(ui.folder.value, '.');
    assert.equal(ui.input.value, '');
    for (const panel of [ui.details,ui.alerts]) {
      assert.equal(panel.hidden, true);
      assert.equal(panel.children.length, 0);
    }
    assert.equal(ui.button.disabled, false);
    assert.equal(ui.alertButton.disabled, false);
    await ui.select('rules');
    ui.tools.toggle();
    assert.equal(ui.button.disabled, true);
    assert.equal(ui.alertButton.disabled, true);
  }
});
