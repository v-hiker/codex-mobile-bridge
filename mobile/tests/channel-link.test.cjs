const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../shared/web/channel-link.js'), 'utf8');

const lan='http://192.168.1.10:8788',pub='https://test.example',other='https://temporary.example';
function fixture(menu={current:pub,rows:[{url:pub}],mode:'auto',localNetwork:false}, fetcher=async()=>new Response('{}'), signals=AbortSignal) {
  let now = 0;
  const calls = [], timers = new Map();
  const window = new EventTarget();
  const document = new EventTarget();
  document.documentElement = {classList:{toggle(){}}};
  window.fetch = fetcher;
  window.prompt = (_, action) => {if(action==='read')return JSON.stringify(menu);calls.push(action); return action.startsWith('verify:') ? 'started' : 'ok';};
  let serial = 0;
  vm.runInNewContext(source, {window, document, location:new URL(menu.current),
    performance:{now:()=>now}, setTimeout:(fn,ms)=>{timers.set(++serial,{fn,at:now+ms});return serial;},
    clearTimeout:id=>timers.delete(id), URL, Request, Response, ReadableStream, Headers, Event, DOMException, AbortController, AbortSignal:signals, csrf:'fixture-token'});
  function advance(ms) {
    now += ms;
    for (const [id, t] of timers) if (now>=t.at) {timers.delete(id);t.fn();}
  }
  return {link:window.BridgeChannelLink, window, calls, advance};
}

test('network changes verify only the current route and debounce an unconfirmed failure', () => {
  const {link,calls,advance} = fixture();
  link.check();link.check();link.result(1,true);
  link.check();link.result(2,false);link.check();
  assert.deepEqual(calls,['verify:1','verify:2']);
  advance(1200);link.result(3,true);
  assert.equal(link.down,false);
  assert.deepEqual(calls,['verify:1','verify:2','verify:3']);
});

test('confirmed outage opens one incident, backs off, and ignores late probe completions', () => {
  const {link,calls,advance} = fixture();
  link.check();link.result(1,false);advance(1200);link.result(2,false);
  assert.equal(link.down,true);
  link.result(1,true);assert.equal(link.down,true);
  advance(6000);link.result(3,false);
  assert.deepEqual(calls.filter(v=>!v.startsWith('verify:')),['unreachable']);
  advance(12000);link.result(4,true);
  assert.equal(link.down,false);
  advance(60000);
  assert.equal(calls.at(-1),'verify:4');
});

test('on a healthy public route only an enabled LAN is considered on Wi-Fi; manual mode stays put',()=>{
  const menu={current:pub,rows:[{url:other},{url:lan},{url:pub}],mode:'auto',localNetwork:false};
  const {link,calls}=fixture(menu);
  link.check();link.result(1,true);
  menu.localNetwork=true;link.check('network');link.result(2,true);
  link.check('tick');link.result(3,true);
  menu.mode='manual';link.check('network');link.result(4,true);
  menu.mode='auto';menu.rows=menu.rows.filter(x=>x.url!==lan);
  link.check('network');link.result(5,true);
  assert.deepEqual(calls.filter(v=>!v.startsWith('verify:')),['prefer:'+JSON.stringify([lan])]);
});

test('on confirmed loss only a LAN can fail over to another public address',()=>{
  for(const [current,localNetwork,expected] of [[lan,false,[other,pub]],[pub,false,[]],[pub,true,[lan]]]){
    const {link,calls,advance}=fixture({current,localNetwork,mode:'auto',rows:[other,lan,pub].map(url=>({url}))});
    link.check();link.result(1,false);advance(1200);link.result(2,false);
    assert.equal(calls.at(-1),expected.length?'outage:'+JSON.stringify(expected):'unreachable');
  }
});

test('successful foreground traffic suppresses a redundant timer proof but never a network-change check',async()=>{
  const {link,window,calls,advance}=fixture();link.start();link.check();link.result(1,true);
  advance(29000);await window.fetch(pub+'/api/sessions');link.check('tick');
  assert.deepEqual(calls.filter(v=>v.startsWith('verify:')),['verify:1']);link.check('network');
  assert.equal(calls.at(-1),'verify:2');link.result(2,true);
  advance(90000);await window.fetch(pub+'/api/sessions');link.check('tick');
  assert.equal(calls.at(-1),'verify:3');
});


test('successful protected GET or POST heals a false outage and enables LAN preference without reload', async()=>{
  for(const method of ['GET','POST']) {
    const menu={current:pub,rows:[{url:pub},{url:lan}],mode:'auto',localNetwork:false};
    const {link,window,calls,advance}=fixture(menu);link.start();
    link.check();link.result(1,false);advance(1200);link.result(2,false);
    assert.equal(link.down,true);menu.localNetwork=true;
    await window.fetch(pub+'/api/sessions', {method});
    assert.equal(link.down,false);
    assert.ok(calls.some(v=>v.startsWith('traffic:')));
    assert.ok(calls.includes('prefer:'+JSON.stringify([lan])));
  }
});
test('traffic invalidates older proof failure and public or rejected responses never heal an outage',async()=>{
  const f=fixture();f.link.start();f.link.check();await f.window.fetch(pub+'/api/sessions');
  f.link.result(1,false);f.advance(1200);assert.equal(f.calls.filter(v=>v.startsWith('verify:')).length,1);
  for(const [path,status] of [['auth',200],['connection/prove',200],['login',200],['pair',200],['sessions',401],['sessions',503]]){
    const {link,window,advance}=fixture(undefined,async()=>new Response('{}',{status}));link.start();
    link.check();link.result(1,false);advance(1200);link.result(2,false);
    await window.fetch(pub+'/api/'+path);assert.equal(link.down,true,path+' '+status);
  }
});

function stalledRead(signal){
  signal.throwIfAborted();
  return new Response(new ReadableStream({start(controller){
    signal.addEventListener('abort',()=>controller.error(signal.reason),{once:true});
    controller.enqueue(Uint8Array.of(1));
  }}));
}
for(const [engine,signals] of [['native',AbortSignal],['legacy',{}]]){
  test(engine+' direct read carries the caller signal and request timeout through a stalled response body',async()=>{
    for(const useRequest of [true,false]){
      let transport;
      const f=fixture(undefined,async(_input,options)=>stalledRead(transport=options.signal),signals);
      f.link.start();
      const owner=new AbortController(),url=pub+'/api/sessions/file';
      const response=await (useRequest?f.window.fetch(new Request(url,{signal:owner.signal})):f.window.fetch(url,{signal:owner.signal}));
      const reader=response.body.getReader();
      assert.deepEqual((await reader.read()).value,Uint8Array.of(1));
      const waiting=reader.read(),reason=new DOMException('Expired',useRequest?'AbortError':'TimeoutError');
      owner.abort(reason);
      assert.equal(transport.aborted,true);
      await assert.rejects(waiting,error=>error.name===reason.name);
    }
  });
  test(engine+' route change cancels direct reads after headers and keeps a submitted write on its original transport',async()=>{
    let writes=0,finishWrite,transport;
    const f=fixture(undefined,async(input,options)=>{
      if(input==='/api/auth')return Response.json({authenticated:true,csrf:'fixture-token',mobileRoutes:{deviceId:'device'}});
      if(options.method==='POST'){writes++;return new Promise(resolve=>{finishWrite=resolve;});}
      return stalledRead(transport=options.signal);
    },signals);
    f.window.prompt=(_,action)=>action==='ready:nonce'?'accepted':null;
    f.link.start();
    const owner=new AbortController(),read=await f.window.fetch(pub+'/api/sessions/file',{signal:owner.signal});
    const reader=read.body.getReader();await reader.read();
    const pending=reader.read();
    const write=f.window.fetch(pub+'/api/messages',{method:'POST',body:'send once'});
    const changed=new Promise(resolve=>f.window.addEventListener('bridge-channel-changed',resolve,{once:true}));
    f.link.prepare(pub,'nonce','device');await changed;
    assert.equal(transport.aborted,true);
    await assert.rejects(pending,{name:'AbortError'});
    assert.equal(owner.signal.aborted,false);
    finishWrite(Response.json({received:true}));
    assert.deepEqual(await (await write).json(),{received:true});assert.equal(writes,1);
  });
}

test('a completed legacy read releases abort listeners and retains native response metadata for clones',async()=>{
  let transport;
  const f=fixture(undefined,async(_input,options)=>{
    transport=options.signal;
    const res=new Response('file',{status:206,statusText:'Partial Content',headers:{'ETag':'"fixture"'}});
    Object.defineProperties(res,{
      url:{value:pub+'/api/file'},type:{value:'basic'},redirected:{value:true}
    });
    return res;
  },{});
  f.link.start();
  const owner=new AbortController();
  const response=await f.window.fetch(pub+'/api/file',{signal:owner.signal});
  const copy=response.clone();
  for(const body of [response,copy]){
    assert.equal(body.url,pub+'/api/file');assert.equal(body.redirected,true);assert.equal(body.type,'basic');
    assert.equal(body.status,206);assert.equal(body.statusText,'Partial Content');
    assert.equal(body.headers.get('etag'),'"fixture"');assert.equal(await body.text(),'file');
  }
  owner.abort();assert.equal(transport.aborted,false);
});
