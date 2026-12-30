import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';

test('only explicitly linked checkouts share the task graph; replacement cannot inherit it', async t => {
  const root = mkdtempSync(join(tmpdir(),'organis-link-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const state = join(root,'state'), main = join(root,'main'), other = join(root,'other');
  const git = (...args) => execFileSync('git',args,{cwd:root,env:{...process.env,
    GIT_CONFIG_GLOBAL:join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'}});
  git('init','-q','-b','main',main);
  git('-C',main,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','example');
  git('-C',main,'worktree','add','-q','-b','side',other);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    ['apps/cli/src/main.mjs','project',...args,'--state-dir',state,'--json'],{encoding:'utf8'}));
  const a = cli('add',main).project.id, b = cli('add',other).project.id;
  const realm = randomUUID();
  const binding = cli('new-project',a,realm);
  const parent = cli('new-task',a,'Parent');
  assert.equal(cli('history',b).history,null);
  const link = cli('link-checkout',b,realm,binding.logicalProjectId);
  assert.notEqual(link.checkoutId,binding.checkoutId);
  const child = cli('new-task',b,'Child');
  const edge = cli('link-task',b,parent.taskId,child.taskId,'parent');
  mkdirSync(join(other,'.ai-context'));
  writeFileSync(join(other,'pending.txt'),'synthetic');
  writeFileSync(join(other,'.ai-context','journal.md'),'Synthetic journal');
  const registry = new ProjectRegistry(state);
  try {
    const first = cli('history',a);
    const second = await registry.taskPreview(b);
    assert.deepEqual(second.history.tasks,[parent,child]);
    assert.deepEqual(first.history.edges,[edge]);
    assert.equal(second.checkout.branch,'side');
    assert.equal(second.checkout.dirty,true);
    assert.equal(first.checkout.dirty,false);
    assert.equal(second.handoff.journal.tail,'Synthetic journal');
    assert.equal(first.handoff.state,'missing');
    const event = {eventId:randomUUID(),status:'interrupted',goal:'Verify',decision:'Wait',rationale:'Pending CI',
      files:['pending.txt'],verification:{command:'npm test',result:'pass'},unresolved:['CI'],next:['Read CI'],
      commit:first.checkout.commit,changes:'clean'};
    function record() {
      return JSON.parse(execFileSync(process.execPath,['apps/cli/src/main.mjs','project','record-memory',
        a,parent.taskId,'--state-dir',state,'--json'],{input:JSON.stringify(event),encoding:'utf8'}));
    }
    assert.equal(record().duplicate,false);
    assert.equal(record().duplicate,true);
    assert.equal(cli('memory',b,parent.taskId).count,1);
    assert.deepEqual(cli('evidence',b,parent.taskId,event.eventId),{taskId:parent.taskId,...event});
    assert.equal((await registry.taskPreview(b)).history.memory[0].comparison,'transfer-required');
    assert.equal(cli('history',a).history.memory[0].comparison,'same-commit');
    assert.equal((await registry.taskPreview(b)).handoff.journal.tail,'Synthetic journal');
    const fleet = cli('register-device',a,'device-1','execution-only','Builder');
    assert.equal(fleet.devices[0].status,'registered');
    assert.equal(cli('pair-device',a,'device-1').devices[0].paired,true);
    assert.deepEqual(cli('devices',b).devices[0].permissions,[]);
    assert.equal(cli('retire-device',a,'device-1').devices[0].status,'retired');
    await assert.rejects(registry.bindCheckout(b,randomUUID(),binding.logicalProjectId));
    await assert.rejects(registry.projectTasks(a,'link',[child.taskId,parent.taskId,'derived']));
    assert.throws(()=>registry.unlinkCheckout(b,binding.checkoutId));
    registry.unlinkCheckout(b,link.checkoutId);
    const isolated = await registry.bindCheckout(b,randomUUID(),binding.logicalProjectId);
    assert.notEqual(isolated.checkoutId,link.checkoutId);
    assert.deepEqual((await registry.projectTasks(b)).tasks,[]);
    assert.deepEqual(cli('devices',b).devices,[]);
    assert.deepEqual((await registry.taskPreview(b)).history.memory,[]);
    renameSync(main,join(root,'saved'));
    mkdirSync(main);
    await assert.rejects(registry.projectTasks(a));
    assert.equal((await registry.addProject(main)).id,a);
    await assert.rejects(registry.projectTasks(a),/Link this registration/);
    assert.equal(existsSync(join(state,'runtime.sqlite')),false);
  } finally { registry.close(); }
});
