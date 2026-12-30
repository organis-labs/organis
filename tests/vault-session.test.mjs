import test from 'node:test';
import assert from 'node:assert/strict';
import {collectionSession} from '../apps/desktop/collection-session.cjs';

function setup() {
  const handlers=new Map(),messages=[];
  const window={isDestroyed:()=>false,webContents:{isDestroyed:()=>false,send:(...args)=>messages.push(args)}};
  const event={sender:window.webContents};
  const session=collectionSession({ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},
    trustedSender:value=>value===event});
  const done=Promise.withResolvers();
  const writer={close:()=>done.resolve(),async *watch(){await done.promise;}};
  return {handlers,messages,window,event,session,writer};
}

test('the renderer can only inspect lifecycle or stop, without session metadata',async()=>{
  const {handlers,messages,window,event,session,writer}=setup();
  assert.deepEqual([...handlers.keys()],['collection:status','collection:stop']);
  const status=handlers.get('collection:status'),stop=handlers.get('collection:stop');
  assert.equal(status(event),'off');
  const running=session.run(window,writer,{stream:'private'});
  assert.equal(status(event),'active');
  for (const op of [status,stop]) {
    assert.throws(()=>op({...event}));
    assert.throws(()=>op(event,'other'));
  }
  session.stop({});
  assert.equal(status(event),'active');
  assert.equal(stop(event),'stopping');
  assert.equal(stop(event),'stopping');
  await running;
  assert.equal(status(event),'off');
  assert.deepEqual(messages,Array(3).fill(['collection:changed']));
});

test('a second request cannot displace a pending collector or keep its own handle',async()=>{
  const {window,session,writer}=setup();
  const running=session.run(window,writer);
  let closed=0;
  await assert.rejects(session.run(window,{close(){closed++;}}));
  await assert.rejects(session.run(window,writer));
  assert.equal(closed,1);
  assert.equal(session.status(),'active');
  session.stop(window);
  await running;
  assert.equal(session.status(),'off');
});

test('collector failure or malformed input releases ownership without forwarding details',async()=>{
  const {window,session,messages}=setup();
  let closed=0;
  await assert.rejects(session.run(window,{async *watch(){throw Error('private');},close(){closed++;}}));
  assert.equal(session.status(),'off');
  await session.run(window,{async *watch(){yield {malformed:true};assert.fail();},close(){closed++;}});
  assert.equal(closed,2);
  assert.equal(session.status(),'off');
  assert.deepEqual(messages,Array(4).fill(['collection:changed']));
});
