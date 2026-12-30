// Explicit opt-in only. Use a new simulator with the lab app installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {recoveredRoom} from '../../tests/fixtures/room-supervisor.mjs';

test('read the recovered result after host restart and app termination',{timeout:150000},async t=>{
  const [device,output]=process.argv.slice(2);
  assert.match(device,/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  const app='org.organis.roomlab';
  const run=(args,options={})=>execFileSync('xcrun',args,{timeout:30000,...options});
  const sim=(...args)=>run(['simctl',...args]);
  const data=sim('get_app_container',device,app,'data').toString().trim();
  const docs=join(data,'Documents');
  assert.ok(!existsSync(join(data,'Library/Application Support/lab-hosts')));
  for (const file of ['lab.json','invite.png',...Array.from({length:5},(_,i)=>'invite-'+(i+2)+'.png')]) {
    assert.ok(!existsSync(join(docs,file)));
  }
  const dir=resolve(output);
  mkdirSync(dir,{mode:0o700});
  const {invite,query}=await recoveredRoom(t,'wrong-result');
  const png=run(['swift','apps/mobile-lab/render-invite.swift'],{input:JSON.stringify(invite)});
  const image=join(docs,'invite.png');
  writeFileSync(image,png,{mode:0o600,flag:'wx'});
  const removeImage=()=>{
    if (existsSync(image) && readFileSync(image).equals(png)) unlinkSync(image);
  };
  try {
    for (const step of ['recoverWrong','recoverRead','recoverAgain']) {
      const marker=join(docs,step+'.done');
      assert.ok(!existsSync(marker));
      const expected=[query.commandId,query.runId,query.attemptId].join('/');
      run(['simctl','launch',device,app],{env:{...process.env,SIMCTL_CHILD_ROOM_LAB_SMOKE:step,
        SIMCTL_CHILD_ROOM_LAB_RESULT:expected}});
      try {
        for (let i=0;i<120 && !existsSync(marker);i++) await delay(250);
        assert.ok(existsSync(marker),step);
        removeImage();
        await delay(800);
        sim('io',device,'screenshot',join(dir,step+'.png'));
        unlinkSync(marker);
      } finally {
        sim('terminate',device,app);
      }
    }
  } finally {
    removeImage();
  }
});
