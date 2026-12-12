'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('web/shell/app.js','utf8');
const apiSource=source.slice(source.indexOf('async function api('),source.indexOf('const workbench='));
function fixture(response,extra={}){
 const window=new EventTarget(),state={invalidations:0,calls:0};let reject;
 window.BridgeChatSyncCache={requireValidation(){state.invalidations++;}};
 const context=vm.createContext({window,AbortController,Error,TypeError,csrf:'fixture',hostUrl:value=>value,t:value=>value,authLost(){},
  fetch:(_url,options)=>{state.calls++;state.signal=options.signal;return response||new Promise((_resolve,no)=>{reject=no;});},...extra});
 vm.runInContext(apiSource+'\nwindow.fixtureApi=api;',context);
 return {window,state,api:window.fixtureApi,fail(){reject(new TypeError('navigation cancelled'));}};
}
for(const event of ['beforeunload','pagehide'])test(event+' cancels an owned read without invalidating saved preview',async()=>{
 const f=fixture(),pending=f.api('/api/sessions/fixture/sync');
 f.window.dispatchEvent(new Event(event));f.fail();await assert.rejects(pending);
 assert.equal(f.state.signal?.aborted,true);assert.equal(f.state.invalidations,0);assert.equal(f.state.calls,1);
});
test('a genuine read network failure still invalidates saved preview',async()=>{
 const f=fixture(),pending=f.api('/api/sessions/fixture/sync');f.fail();await assert.rejects(pending);
 assert.equal(f.state.invalidations,1);
});
test('navigation never cancels or replays a write',async()=>{
 const f=fixture(),pending=f.api('/api/sessions/fixture/send',{text:'fixture'});
 f.window.dispatchEvent(new Event('pagehide'));assert.equal(f.state.signal,undefined);
 f.fail();await assert.rejects(pending);assert.equal(f.state.calls,1);assert.equal(f.state.invalidations,1);
});

test('navigation also cancels a read with a caller signal without aborting that caller',async()=>{
 const f=fixture(),upstream=new AbortController(),pending=f.api('/api/sessions/fixture/sync',undefined,upstream.signal);
 f.window.dispatchEvent(new Event('pagehide'));f.fail();await assert.rejects(pending);
 assert.equal(f.state.signal.aborted,true);assert.equal(upstream.signal.aborted,false);assert.equal(f.state.invalidations,0);
});
test('caller cancellation is forwarded into the read controller',async()=>{
 const f=fixture(),upstream=new AbortController(),pending=f.api('/api/sessions/fixture/sync',undefined,upstream.signal);
 upstream.abort();f.fail();await assert.rejects(pending);
 assert.equal(f.state.signal.aborted,true);assert.equal(f.state.invalidations,0);
});
test('leaving a chat can cancel the response body after its headers arrive',async()=>{
 let reading,finish;
 const bodyStarted=new Promise(resolve=>{reading=resolve;});
 const body=new Promise(resolve=>{finish=resolve;});
 const f=fixture({status:200,ok:true,json(){reading();return body;}});
 const upstream=new AbortController(),pending=f.api('/api/sessions/fixture/sync',undefined,upstream.signal);
 await bodyStarted;
 upstream.abort();
 assert.equal(f.state.signal.aborted,true);
 assert.equal(f.state.invalidations,0);
 finish({});await pending;
});

test('the read-only activity POST is cancelled during navigation without revoking preview',async()=>{
 const f=fixture(),pending=f.api('/api/activity',{hosts:{local:['fixture']}});
 f.window.dispatchEvent(new Event('pagehide'));f.fail();await assert.rejects(pending);
 assert.equal(f.state.signal.aborted,true);assert.equal(f.state.invalidations,0);assert.equal(f.state.calls,1);
});

for(const event of ['beforeunload','pagehide'])test(event+' prevents a late subscription read and pageshow restores reads',async()=>{
 const f=fixture();f.window.dispatchEvent(new Event(event));
 for(const [path,body] of [['/api/clients',undefined],['/api/activity',{hosts:{local:['fixture']}}]]){
  await assert.rejects(f.api(path,body),{name:'AbortError'});
 }
 assert.equal(f.state.calls,0);assert.equal(f.state.invalidations,0);
 f.window.dispatchEvent(new Event('pageshow'));
 const pending=f.api('/api/clients');assert.equal(f.state.calls,1);
 f.fail();await assert.rejects(pending);assert.equal(f.state.invalidations,1);
});

test('a write after beforeunload retains its result and is never replayed',async()=>{
 const f=fixture();f.window.dispatchEvent(new Event('beforeunload'));
 const pending=f.api('/api/sessions/fixture/send',{text:'fixture'});
 assert.equal(f.state.calls,1);assert.equal(f.state.signal,undefined);
 f.fail();await assert.rejects(pending);assert.equal(f.state.calls,1);
});

test('cancelled beforeunload automatically unlocks visible reads and pagehide cancels the timer',async()=>{
 const document=new EventTarget();document.hidden=false;
 const timers=new Map();let nextId=0;
 const setTimeout=(fn,ms)=>{const id=++nextId;timers.set(id,{fn,ms});return id;};
 const clearTimeout=id=>{timers.delete(id);};
 const f=fixture(undefined,{document,setTimeout,clearTimeout});
 f.window.dispatchEvent(new Event('beforeunload'));
 await assert.rejects(f.api('/api/clients'),{name:'AbortError'});
 const timerEntry=[...timers.entries()].find(([,entry])=>entry.ms===1500);
 assert.ok(timerEntry);
 timers.delete(timerEntry[0]);
 document.hidden=true;
 timerEntry[1].fn();
 await assert.rejects(f.api('/api/clients'),{name:'AbortError'});
 document.hidden=false;
 timerEntry[1].fn();
 const pending=f.api('/api/clients');assert.equal(f.state.calls,1);f.fail();await assert.rejects(pending);
 f.window.dispatchEvent(new Event('beforeunload'));
 assert.equal(timers.size,1);
 f.window.dispatchEvent(new Event('pagehide'));
 assert.equal(timers.size,0);
 await assert.rejects(f.api('/api/clients'),{name:'AbortError'});
});

test('pagehide recovers on foreground, focus, visibilitychange, and visible user gesture without pageshow',async()=>{
 for(const recover of [
  (window,document)=>{document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));},
  (window,document)=>{document.hidden=false;window.dispatchEvent(new Event('focus'));},
  (window)=>{window.dispatchEvent(Object.assign(new Event('bridge-chat-foreground'),{detail:{foreground:true}}));},
  (window,document)=>{document.hidden=false;window.dispatchEvent(new Event('pointerdown'));},
  (window,document)=>{document.hidden=false;window.dispatchEvent(new Event('keydown'));},
 ]){
  const document=new EventTarget();document.hidden=true;
  const f=fixture(undefined,{document});
  f.window.dispatchEvent(new Event('pagehide'));
  await assert.rejects(f.api('/api/clients'),{name:'AbortError'});
  // Hidden focus/gesture events must not prematurely clear leaving.
  f.window.dispatchEvent(new Event('focus'));
  f.window.dispatchEvent(new Event('pointerdown'));
  f.window.dispatchEvent(Object.assign(new Event('bridge-chat-foreground'),{detail:{foreground:false}}));
  await assert.rejects(f.api('/api/clients'),{name:'AbortError'});
  recover(f.window,document);
  const pending=f.api('/api/clients');assert.equal(f.state.calls,1);
  f.fail();await assert.rejects(pending);
 }
});
