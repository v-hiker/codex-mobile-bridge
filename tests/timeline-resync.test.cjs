'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('web/features/chat/timeline.js','utf8');
function fixture(pages){
 let change;
 const ctx=vm.createContext({window:{BridgeUpdates:{listen(_spec,callback){change=callback;return ()=>{};}}},BridgeI18n:{t:s=>s}});
 vm.runInContext(source,ctx);const Type=vm.runInContext('ChatTimeline',ctx),abort=new AbortController(),calls=[],received=[];
 const ui=Object.assign(Object.create(Type.prototype),{sequence:1,epoch:'same',before:'same.old',generation:0,windowRevision:0,abort,active:()=>true,updateSpec:{kind:'session'},
  read:async(action,params)=>{calls.push({...params});return pages.shift();},
  apply(page,reset){assert.equal(reset,false);received.push(...page.rows);this.sequence=page.sequence;if(!pages.length)abort.abort();},pause:async()=>{}});
 ui.updates();return {ui,calls,received,change};
}
test('bounded resync retains the loaded cursor and revisits edits made during catch-up',async()=>{
 const f=fixture([{sequence:30,rows:['a'],next:'same.a'}, {sequence:32,rows:['b'],next:null}, {sequence:34,rows:['a-edited'],next:null}]);
 await f.change();assert.deepEqual(f.received,['a','b']);assert.equal(f.calls.length,2);
 await f.change();assert.deepEqual(f.received,['a','b','a-edited']);assert.deepEqual(f.calls.map(c=>c.after),[1,1,30]);
 assert.deepEqual(f.calls.map(c=>c.through),['','same.a','']);assert.ok(f.calls.every(c=>c.start==='same.old'&&c.paged===1));
});
test('history expansion during catch-up restarts bounded resync without clearing rows',async()=>{
 const f=fixture([{sequence:20,rows:['discard'],next:'same.x'},{sequence:21,rows:['fresh'],next:null}]);
 const read=f.ui.read;let first=true;f.ui.read=async(...args)=>{const page=await read(...args);if(first){first=false;f.ui.windowRevision++;f.ui.before='same.older';}return page;};
 await f.change();assert.deepEqual(f.received,['fresh']);assert.equal(f.calls[1].after,-1);assert.equal(f.calls[1].through,'');assert.equal(f.calls[1].start,'same.older');
});

function syncProjection(){
 const context=vm.createContext({queueMicrotask,window:{},document:{hidden:false},navigator:{onLine:true},timelineText:text=>text,chatTurnStopped:status=>['interrupted','failed'].includes(status)});
 vm.runInContext(fs.readFileSync('web/features/chat/sync-transport.js','utf8'),context);
 vm.runInContext(fs.readFileSync('web/features/chat/timeline-sync.js','utf8'),context);
 return vm.runInContext('({mergeChatSyncRows,carryChatSyncContext,ChatTimelineSync,window,document,navigator})',context);
}

test('a newer folded summary can end a wait before an already open page catches up',()=>{
 const {ChatTimelineSync}=syncProjection();
 const sleep={durationMs:90000,startedAt:1798000000000,running:true};
 const row={key:'g',kind:'processPage',turnId:'turn',sleep};
 const step={key:'s',turnId:'turn',kind:'sleep',sleep,text:'details'};
 const group={loadedVersion:'1',version:'2',rows:[step]};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{host:{},turns:new Map(),rows:[row],processes:new Map([['g',group]])});
 assert.equal(sync.project()[1].sleep.running,true);
 delete row.sleep;
 assert.equal(sync.project()[1].sleep.running,false);
 assert.equal(sync.project()[1].text,'details');
 assert.equal(step.sleep.running,true);
});

test('a recovered original input precedes its running process before and after hydration',()=>{
 const {ChatTimelineSync}=syncProjection(),frames=[];
 const host={renderSync(page){this.cached=page.cached;frames.push(page.rows.map(row=>row.key));}};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},host,rows:[],turns:new Map(),processes:new Map(),files:new Map(),ranges:new Map(),refreshRunning(){}});
 const question={key:'question',role:'user',originalQuestion:true,turnId:'running',order:20,text:'Original input'};
 const step={key:'step',role:'assistant',phase:'commentary',turnId:'running',order:1,text:'Working'};
 sync.accept({recordPage:1,index:[question,step],rows:[question,step],turns:[{id:'running',status:'inProgress'}]},{cached:true});
 assert.deepEqual(Array.from(sync.rows,row=>row.key),['question','step']);
 sync.accept({rows:[step,{...step,key:'next-step',order:2}]});
 assert.deepEqual(Array.from(sync.rows,row=>row.key),['question','step','next-step']);
 sync.accept({rows:[{...question,order:0},step,{...step,key:'next-step',order:2}]});
 assert(frames.every(rows=>rows[0]==='question'),'no intermediate paint may place the original input at the bottom');
});

test('ordering never promotes steering or approval replies as original inputs',()=>{
 const {mergeChatSyncRows:merge}=syncProjection();
 const rows=[{key:'process',turnId:'turn',role:'activity'},
  {key:'steer',turnId:'turn',role:'user',originalQuestion:false},
  {key:'approval',turnId:'turn',role:'user',originalQuestion:true,interaction:'response'}];
 assert.deepEqual(Array.from(merge([],rows),row=>row.key),rows.map(row=>row.key));
});

function bodyReads(){
 const {ChatTimelineSync,window}=syncProjection(),calls=[];
 window.BridgeChatSync.read=(_target,mode,params,source,active,signal)=>new Promise((resolve,reject)=>calls.push({mode,params,source,active,signal,resolve,reject}));
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},clearRevision:0,bodyReads:new Map(),rows:[],processes:new Map(),active:()=>true});
 return {sync,calls};
}
test('concurrent readers of the same body chunk share one request and can retry a failure',async()=>{
 const {sync,calls}=bodyReads(),query={key:'reply',version:'v1',offset:0};
 const first=sync.read('body',query),second=sync.read('body',{offset:0,version:'v1',key:'reply'});
 assert.equal(calls.length,1);
 calls[0].reject(Error('connection interrupted'));
 assert.deepEqual((await Promise.allSettled([first,second])).map(result=>result.status),['rejected','rejected']);
 assert.equal(sync.bodyReads.size,0);
 const retry=sync.read('body',query);assert.equal(calls.length,2);
 calls[1].resolve({...query,text:'complete',next:null});assert.equal((await retry).text,'complete');
 assert.equal(sync.bodyReads.size,0);
});
test('a late body response cannot trigger another recent refresh after the row advanced',async()=>{
 const {sync,calls}=bodyReads(),query={key:'reply',version:'v1',offset:0};
 let refreshes=0;
 sync.rows=[query];sync.resume=()=>refreshes++;
 const first=sync.read('body',query),next=sync.read('body',{...query,offset:5});
 sync.rows=[{...query,version:'v2'}];
 calls[0].resolve({...query,version:'v2',text:'new',next:null});
 calls[1].reject(Object.assign(Error('replaced'),{code:'sync_cursor_changed'}));
 const results=await Promise.allSettled([first,next]);
 assert.deepEqual(results.map(result=>result.reason.code),['sync_cursor_changed','sync_cursor_changed']);
 assert.equal(refreshes,0);
});
test('a newer body shared by copy and display requests only one silent catch-up',async()=>{
 const {sync,calls}=bodyReads(),query={key:'reply',version:'v1',offset:0};
 let refreshes=0;
 sync.rows=[query];sync.loop=true;sync.resume=()=>refreshes++;
 const reads=[sync.read('body',query),sync.read('body',query)];
 calls[0].resolve({...query,version:'v2',text:'new',next:null});
 const results=await Promise.allSettled(reads);
 assert.equal(refreshes,1);assert.equal(calls.length,1);
 assert.ok(results.every(result=>result.reason.refreshing&&result.reason.code==='sync_cursor_changed'));
});
test('a cursor change refreshes an open process but cannot resurrect a deleted reply',async()=>{
 const {sync,calls}=bodyReads(),query={key:'step',version:'v1',offset:0};
 let refreshes=0;
 sync.processes.set('group',{rows:[query]});sync.resume=()=>refreshes++;
 const step=sync.read('body',query),deleted=sync.read('body',{...query,key:'gone'});
 for(const call of calls)call.reject(Object.assign(Error('removed'),{code:'sync_cursor_changed'}));
 const results=await Promise.allSettled([step,deleted]);
 assert.equal(refreshes,1);
 assert.ok(results.every(result=>result.reason.code==='sync_cursor_changed'&&!result.reason.refreshing));
});
test('body sharing never crosses offsets, versions, cache clearing, signals or file patches',async()=>{
 const {sync,calls}=bodyReads(),query={key:'reply',version:'v1',offset:0};
 const old=sync.read('body',query);sync.clearRevision++;
 const reads=[sync.read('body',query),sync.read('body',{...query,offset:10}),sync.read('body',{...query,version:'v2'}),
  sync.read('body',query,'live'),...Array.from({length:2},()=>sync.read('body',{...query,fileIndex:0})),
  ...Array.from({length:2},()=>sync.read('body',query,'manual',new AbortController().signal))];
 assert.equal(calls.length,9);assert.equal(calls[0].active(),false);
 for(const call of calls)call.resolve({...call.params,text:'current',next:null});
 assert.equal(await old,null);assert.equal((await Promise.all(reads)).length,8);assert.equal(sync.bodyReads.size,0);
});

test('opening process disclosure drains every page and closing cancels further reads',async()=>{
 const {ChatTimelineSync}=syncProjection(),calls=[];
 const group={cursor:'process',version:'v1',rows:[],turnId:'turn'};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{abort:new AbortController(),target:{},host:{},files:new Map(),turns:new Map([['turn',{status:'completed'}]]),processes:new Map([['process',group]]),active:()=>true,paint(){},
  read:async(_mode,query)=>{calls.push(query);return {rows:[{key:String(calls.length),order:calls.length}],next:calls.length<3?String(calls.length):null};}});
 sync.disclosure('turn',true);
 await new Promise(setImmediate);
 assert.equal(calls.length,3);
 assert.equal(group.rows.length,3);
 assert.equal(group.next,null);
 group.loadedVersion=null;group.rows=[];calls.length=0;
 sync.read=async()=>{calls.push({});sync.disclosure('turn',false);return {rows:[],next:'next'};};
 sync.disclosure('turn',true);await new Promise(setImmediate);
 assert.equal(calls.length,1);
});
test('a visible running process drains its older pages without waiting for a disclosure click',async()=>{
 const {ChatTimelineSync}=syncProjection(),calls=[];
 const group={cursor:'process',version:'v1',rows:[],turnId:'turn'};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{abort:new AbortController(),target:{},host:{},files:new Map(),turns:new Map([['turn',{status:'inProgress'}]]),processes:new Map([['process',group]]),active:()=>true,paint(){},
  read:async(_mode,query)=>{calls.push(query);return query.after==='latest'?{rows:[{key:'recent',order:2}],previous:'recent',next:null}:{rows:[{key:'earlier',order:1}],previous:null,next:'recent'};}});
 sync.refreshRunning();await new Promise(setImmediate);
 assert.equal(group.open,true);assert.equal(calls.length,2);assert.deepEqual(Array.from(group.rows,row=>row.key),['earlier','recent']);assert.equal(group.previous,null);
});

test('a folded process stays idle until reopened, including across live updates',async()=>{
 const {ChatTimelineSync}=syncProjection(),calls=[];
 const group={cursor:'process',version:'v1',rows:[],turnId:'turn'};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},host:{},rows:[],processes:new Map([['process',group]]),
  turns:new Map([['turn',{status:'inProgress'}]]),active:()=>true,readProcess:async key=>{calls.push(key);group.loadedVersion=group.version;}});
 sync.disclosure('turn',false);sync.refreshRunning();
 group.version='v2';sync.refreshRunning();assert.deepEqual(calls,[]);
 sync.disclosure('turn',true);await new Promise(setImmediate);
 assert.deepEqual(calls,['process']);assert.equal(group.loadedVersion,'v2');
});

for(const choice of ['open','closed','other-turn'])test(`cached process disclosure survives fresh history only for the same process: ${choice}`,async()=>{
 const {ChatTimelineSync}=syncProjection(),calls=[];
 const host={cached:true,renderSync(page){this.cached=page.cached;}};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},host,rows:[],turns:new Map(),processes:new Map(),files:new Map(),ranges:new Map(),active:()=>true,refreshRunning(){},
  read:async(mode,query)=>{calls.push({mode,...query});return {rows:[{key:'fresh-step',turnId:'turn',role:'activity',order:1}],next:null,previous:null};}});
 const page=(turnId,cursor)=>({index:[{key:'process'}],rows:[{key:'process',kind:'processPage',turnId,order:0}],turns:[{id:turnId,status:'completed',processes:[{key:'process',processCursor:cursor,version:cursor}]}]});
 sync.accept(page('turn','cached-cursor'),{cached:true});
 sync.disclosure('turn',true);
 if(choice==='closed')sync.disclosure('turn',false);
 assert.equal(calls.length,0,'a cached screen must not read with stale cursors');
 await sync.mergeRecent(page(choice==='other-turn'?'different-turn':'turn','fresh-cursor'),'manual');
 await new Promise(setImmediate);
 assert.equal(calls.length,choice==='open'?1:0);
 if(choice==='open'){
  assert.equal(calls[0].key,'fresh-cursor');
  assert.equal(sync.processes.get('process').rows[0].key,'fresh-step');
 }
});

test('native range order updates older rows without crossing the current turn',()=>{
 const {mergeChatSyncRows:merge}=syncProjection();
 const row=(key,order)=>({key,order,role:'user'});
 let rows=merge([],[row('old-start',10),row('old-tail',20)]);
 rows=merge(rows,[row('old-tail',20),row('running-input',22),row('running-answer',23)]);
 rows=merge(rows,[row('old-start',4),row('old-backfill',19),row('old-tail',22)],{older:true,range:true});
 assert.deepEqual(Array.from(rows,row=>row.key),['old-start','old-backfill','old-tail','running-input','running-answer']);
 rows=merge(rows,[row('earlier-unseen',0)],{older:true});
 assert.deepEqual(Array.from(rows,row=>row.key),['earlier-unseen','old-start','old-backfill','old-tail','running-input','running-answer']);
});

test('a recent projection missing usage keeps only verified context and honors unsupported',()=>{
 const {carryChatSyncContext:carry}=syncProjection();
 const first={contextUsage:{usedTokens:500,contextWindow:2000},contextUsageStatus:'available',lastPromptContextUsage:{usedTokens:320}};
 const missing=carry({status:'active'},first);
 assert.equal(missing.contextUsage.cached,true);
 assert.equal(missing.contextUsage.usedTokens,500);
 assert.equal(missing.lastPromptContextUsage.usedTokens,320);
 assert.equal(carry({contextUsage:{usedTokens:0,contextWindow:2000}},missing).contextUsage.usedTokens,0);
 const unsupported=carry({contextUsageStatus:'unsupported'},missing);
 assert.equal(unsupported.contextUsage,null);
 assert.equal(carry({contextUsage:{usedTokens:25,contextWindow:2000}},unsupported).contextUsage.usedTokens,25);
});


test('an authorized first-screen preview only exposes readings and yields to live context',()=>{
 const {ChatTimelineSync}=syncProjection(),previews=[];
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},rows:[],turns:new Map(),
  files:new Map(),processes:new Map(),host:{renderCachedContext:meta=>previews.push(meta),renderSync(){}},refreshRunning(){}});
 sync.accept({rows:[],meta:{loadingHistory:true,contextUsage:null}});
 const contextUsage={usedTokens:20,contextWindow:100};
 sync.accept({rows:[],meta:{connected:true,contextUsage,capabilities:{compact:true},requests:[{id:'saved'}]}},{cached:true});
 assert.deepEqual(Object.keys(previews[0]),['contextUsage']);
 assert.equal(previews[0].contextUsage,contextUsage);
 assert.equal(sync.value.meta.contextUsage,null);
 sync.accept({rows:[],meta:{connected:true,contextUsageStatus:'unavailable'}});
 assert.equal(sync.value.meta.contextUsage.usedTokens,20);
 assert.equal(sync.value.meta.contextUsage.cached,true);
 assert.equal(sync.value.meta.capabilities,undefined);
 sync.accept({rows:[],meta:{connected:true,contextUsage:{usedTokens:35,contextWindow:100}}});
 assert.equal(sync.value.meta.contextUsage.usedTokens,35);
 assert.equal(sync.value.meta.contextUsage.cached,undefined);
 sync.accept({rows:[],meta:{contextUsageStatus:'unsupported'}});
 sync.accept({rows:[],meta:{contextUsage}},{cached:true});
 assert.equal(previews.length,1);
 assert.equal(sync.value.meta.contextUsage,null);
});

test('offline archive process descriptors keep their source position in the flat timeline',()=>{
 const {ChatTimelineSync}=syncProjection();
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{offline:true},rows:[],turns:new Map(),
  files:new Map(),processes:new Map(),host:{renderSync(){}},refreshRunning(){}});
 const turnId='saved';
 sync.accept({rows:[{key:'question',role:'user',order:0,turnId},{key:'answer',role:'assistant',order:2,turnId}],
  turns:[{id:turnId,status:'completed',processes:[{key:'group',processCursor:'offline-group',order:1}]}]});
 assert.deepEqual(Array.from(sync.project(),row=>row.key),['question','process-earlier:group','process-later:group','answer']);
 assert.equal(sync.processes.get('group').cursor,'offline-group');
});

test('offline process can expand from a cached screen without replacing newer live rows',async()=>{
 const {ChatTimelineSync}=syncProjection(),calls=[],group={cursor:'online.process',version:'live',rows:[{key:'current',version:'newer',text:'Live update',order:2}],turnId:'turn'};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{offline:true},host:{cached:true},files:new Map(),turns:new Map([['turn',{status:'completed'}]]),processes:new Map([['process',group]]),active:()=>true,paint(){},
  read:async()=>{calls.push('archive');return {rows:[{key:'earlier',version:'saved',text:'Earlier saved process',order:1},{key:'current',version:'older',text:'Old snapshot',order:2}]};}});
 group.open=true;await sync.fillProcess('process');
 assert.equal(calls.length,1);
 assert.deepEqual(Array.from(group.rows,row=>row.text),['Earlier saved process','Live update']);
});


test('a connecting empty response does not suppress a later local first screen',async()=>{
 const {ChatTimelineSync}=syncProjection();let release;
 const preview=new Promise(resolve=>{release=resolve;});
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{abort:new AbortController(),target:{scope:'s'},rows:[],clearRevision:0,
  initial:{preview,promise:Promise.resolve({page:{index:[],rows:[],meta:{loadingHistory:true},turns:[]}}),valid:()=>true,mayPreview:()=>true,close(){}},
  active:()=>true,accept(page,options){this.rows=page.rows;this.host.cached=!!options?.cached;},host:{active:()=>true},
  mergeRecent:async()=>{},});
 await sync.start();release({index:[{key:'saved'}],rows:[{key:'saved',text:'Saved first screen'}]});
 await new Promise(setImmediate);assert.equal(sync.rows[0]?.text,'Saved first screen');
});

test('a changed process cursor requests a fresh screen instead of leaving a permanent retry button',async()=>{
 const {ChatTimelineSync}=syncProjection(),group={cursor:'process',version:'v1',loadedVersion:'v1',rows:[{key:'old'}],turnId:'turn',next:'removed',open:true};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},host:{},files:new Map(),turns:new Map([['turn',{status:'completed'}]]),processes:new Map([['process',group]]),active:()=>true,paint(){},
  read:async()=>{throw Object.assign(Error('Process changed'),{status:409,code:'sync_cursor_changed'});}});
 await sync.readProcess('process','later');
 assert.equal(sync.needsRefresh,true);assert.equal(group.next,null);assert.equal(group.loadedVersion,null);
 assert.deepEqual(group.rows,[{key:'old'}],'keep previously visible content during refresh');
});

test('returning to a visible chat retries open failed processes without deleting its displayed rows',()=>{
 const {ChatTimelineSync}=syncProjection(),group={cursor:'process',version:'v1',loadedVersion:'v1',rows:[{key:'saved'}],turnId:'turn',error:'later',open:true};
 let reads=0;
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},host:{},active:()=>true,processes:new Map([['process',group]]),turns:new Map(),loop:true,readChange(){reads++;}});
 sync.resume();
 assert.equal(sync.needsRefresh,true);assert.equal(group.error,null);assert.equal(group.loadedVersion,null);
 assert.equal(group.rows[0].key,'saved');assert.equal(reads,1);
});

test('reconnecting with an unchanged sourceVersion still restores degraded live status',async()=>{
 const window=new EventTarget();
 const statuses=[];let merged=0,listener;
 window.BridgeUpdates={listen(_spec,callback,opts){listener={callback,opts};return ()=>{};}};
 const context=vm.createContext({queueMicrotask,window,timelineText:s=>s,chatTurnStopped:s=>['interrupted','failed'].includes(s)});
 vm.runInContext(fs.readFileSync('web/features/chat/timeline-sync.js','utf8'),context);
 const ChatTimelineSync=vm.runInContext('ChatTimelineSync',context);
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{
  abort:new AbortController(),target:{updates:{kind:'session'}},
  host:{status:text=>statuses.push(text)},
  enabled:true,version:'same',active:()=>true,refreshRunning(){},reconcile:async()=>{},unavailable:()=>false,
  read:async()=>({sourceVersion:'same'}),mergeRecent:async()=>{merged++;}
 });
 sync.updates();
 listener.opts.failed(Error('socket dropped'));
 assert.equal(statuses.at(-1),'重新连接中');
 await sync.readChange();
 assert.equal(merged,1,'unchanged sourceVersion after failure must still restore meta/status');
 await sync.readChange();
 assert.equal(merged,2,'subsequent healthy reads also refresh connection metadata when sourceVersion is unchanged');
});

test('readChange recovery after transient failure clears degraded state and ignores AbortError status',async()=>{
 const {ChatTimelineSync}=syncProjection();
 const statuses=[];let merged=0,mode='throw-http';
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{
  abort:new AbortController(),target:{},
  host:{status:text=>statuses.push(text)},
  enabled:true,version:'same',active:()=>true,refreshRunning(){},reconcile:async()=>{},unavailable:()=>false,
  read:async()=>{
   if(mode==='throw-http')throw Object.assign(Error('timeout'),{status:503});
   if(mode==='throw-abort')throw Object.assign(Error('Page is leaving'),{name:'AbortError'});
   return {sourceVersion:'same'};
  },
  mergeRecent:async()=>{merged++;}
 });
 assert.equal(await sync.readChange(),false);
 assert.deepEqual(statuses,['重新连接中']);
 mode='ok';
 await sync.readChange();
 assert.equal(merged,1);
 mode='throw-abort';
 assert.equal(await sync.readChange(),false);
 assert.equal(statuses.length,1,'AbortError must not set reconnecting status');
});

test('cached process rows hydrate immediately without network and survive clearWindow until live load',async()=>{
 const window={BridgeChatSyncCache:{
  localPreviewProcess(scope,key){
   if(scope==='s'&&key==='proc-1')return {rows:[{key:'cached-step',role:'activity',text:'Saved step',order:1,turnId:'t1'}]};
   return null;
  },
 }};
 const context=vm.createContext({
  queueMicrotask,
  window,
  timelineText:s=>s,
  chatTurnStopped:status=>['interrupted','failed'].includes(status),
  chatFinalAnswer:row=>row.role==='assistant'&&row.phase==='final_answer',
 });
 vm.runInContext(fs.readFileSync('web/features/chat/timeline-sync.js','utf8'),context);
 const ChatTimelineSync=vm.runInContext('ChatTimelineSync',context);
 let liveReads=0,releaseLiveProcess=null;
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{
  abort:new AbortController(),target:{scope:'s'},host:{cached:true,renderSync(p){this.cached=p.cached;}},
  rows:[],turns:new Map(),processes:new Map(),files:new Map(),ranges:new Map(),clearRevision:0,
  active:()=>true,refreshRunning(){},
  read:async(mode,query)=>{
   liveReads++;
   if(mode==='process'){
    if(releaseLiveProcess)await new Promise(resolve=>{releaseLiveProcess=resolve;});
    return {rows:[{key:'live-step',role:'activity',text:'Live step',order:1,turnId:'t1'}],next:null,previous:null};
   }
   return {index:[],rows:[],turns:[]};
  },
 });
 const page={
  index:[{key:'u1'},{key:'proc-1',kind:'processPage',turnId:'t1',processKey:'proc-1'},{key:'a1'}],
  rows:[{key:'u1',role:'user',order:0,turnId:'t1'},{key:'proc-1',kind:'processPage',turnId:'t1',processKey:'proc-1',order:1},{key:'a1',role:'assistant',phase:'final_answer',order:4,turnId:'t1'}],
  turns:[{id:'t1',status:'inProgress',processes:[{key:'proc-1',processCursor:'c1',version:'v1',order:1}]}],
 };
 sync.accept(page,{cached:true});
 await new Promise(setImmediate);
 const group=sync.processes.get('proc-1');
 assert.equal(liveReads,0,'cached preview hydration must not perform network reads');
 assert.equal(group.cachedPreview,true);
 assert.deepEqual(Array.from(group.rows,r=>r.key),['cached-step']);
 assert.deepEqual(Array.from(sync.project(),r=>r.key),['u1','process-earlier:proc-1','cached-step','process-later:proc-1','a1']);

 releaseLiveProcess=()=>undefined;
 const pendingLive=sync.mergeRecent({...page,turns:[{id:'t1',status:'completed',processes:[{key:'proc-1',processCursor:'c1',version:'v1',order:1}]}]});
 await pendingLive;
 const restored=sync.processes.get('proc-1');
 assert.equal(restored.cachedPreview,true,'cached preview rows must remain visible while live readProcess is in flight');
 assert.deepEqual(Array.from(restored.rows,r=>r.key),['cached-step']);

 releaseLiveProcess();
 releaseLiveProcess=null;
 await new Promise(setImmediate);
 assert.equal(liveReads,1);
 assert.equal(restored.cachedPreview,false);
 assert.deepEqual(Array.from(restored.rows,r=>r.key),['live-step']);
});

test('renderChatProgress displays connecting state with spinner while live status catches up',()=>{
 function makeEl(tag){
  const el={tagName:tag.toUpperCase(),dataset:{},attributes:{},children:[],hidden:false,textContent:'',
   setAttribute(k,v){this.attributes[k]=v;},getAttribute(k){return this.attributes[k];},
   replaceChildren(...kids){this.children=kids;},append(...kids){this.children.push(...kids);}};
  return el;
 }
 const context=vm.createContext({
  BridgeI18n:{t:s=>s,language:()=>'zh',locale:()=>'zh-CN'},
  document:{createElement:makeEl},
  window:{addEventListener(){}},
 });
 vm.runInContext(fs.readFileSync('web/features/chat/activity.js','utf8'),context);
 const renderChatProgress=vm.runInContext('renderChatProgress',context);
 const node=makeEl('div');
 const s1=renderChatProgress(node,{agentName:'Antigravity',connected:false,fresh:false,connecting:true});
 assert.equal(s1,'connecting');
 assert.equal(node.dataset.state,'connecting');
 assert.equal(node.hidden,false);
 assert.equal(node.children[0].tagName,'I');
 assert.equal(node.children[1].textContent,'Antigravity 正在同步最新进度…');

 const s2=renderChatProgress(node,{agentName:'Antigravity',connected:false,fresh:false,connecting:false});
 assert.equal(s2,'unknown');
 assert.equal(node.dataset.state,'unknown');
 assert.equal(node.children.length,1);
 assert.equal(node.children[0].textContent,'Antigravity 运行状态暂不可用');
});

test('late cached preview never replaces a newer live refresh after a pending first response',async()=>{
 const {ChatTimelineSync}=syncProjection();let release;
 const preview=new Promise(resolve=>{release=resolve;});
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{abort:new AbortController(),target:{scope:'s'},rows:[],clearRevision:0,
  initial:{preview,promise:Promise.resolve({page:{index:[],rows:[],meta:{loadingHistory:true}}}),valid:()=>true,mayPreview:()=>true,close(){}},
  active:()=>true,host:{active:()=>true},accept(page){this.rows=page.rows;},mergeRecent:async()=>{}});
 await sync.start();sync.value={meta:{loadingHistory:false}};sync.rows=[{key:'live',text:'Verified live reply'}];
 release({rows:[{key:'saved',text:'Stale cache'}]});await new Promise(setImmediate);
 assert.equal(sync.rows[0].key,'live');
});

test('pending live history retains cached rows and permissions until a complete authoritative page',async()=>{
 const {ChatTimelineSync}=syncProjection(),host={active:()=>true,renderSync(page){this.cached=page.cached;}};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},host,rows:[],turns:new Map(),processes:new Map(),files:new Map(),ranges:new Map(),active:()=>true,
  refreshRunning(){assert.equal(this.host.cached,false);}});
 sync.accept({index:[{key:'saved'}],rows:[{key:'saved',text:'Saved reply'}],hasMore:true,before:'local-cursor'},{cached:true});
 await sync.mergeRecent({index:[],rows:[],meta:{loadingHistory:true}},'manual');
 assert.equal(host.cached,true);assert.equal(sync.rows[0].text,'Saved reply');assert.equal(sync.before,'local-cursor');
 await sync.mergeRecent({index:[],rows:[],meta:{loadingHistory:false}},'live');
 assert.equal(host.cached,false);assert.equal(sync.rows.length,0);
});

test('a late preview respects native visibility independently of connectivity',async()=>{
 const f=syncProjection();let release;
 const preview=new Promise(resolve=>release=resolve),page={rows:[{key:'saved',text:'Saved first screen'}]};
 const sync=Object.assign(Object.create(f.ChatTimelineSync.prototype),{abort:new AbortController(),target:{scope:'s'},rows:[],clearRevision:0,
  initial:{preview,promise:Promise.resolve({page:{index:[],rows:[],meta:{loadingHistory:true}}}),valid:()=>true,mayPreview:()=>true,close(){}},
  active:()=>true,host:{active:()=>true},accept(page){this.rows=page.rows;},mergeRecent:async()=>{}});
 await sync.start();f.window.BridgeChatForeground=false;release(page);await new Promise(setImmediate);
 assert.equal(sync.rows.length,0,'native background may not apply a delayed cache snapshot');
 f.window.BridgeChatForeground=true;f.navigator.onLine=false;assert.equal(sync.previewActive(),true);
 f.document.hidden=true;assert.equal(sync.previewActive(),false);
 f.document.hidden=false;sync.abort.abort();assert.equal(sync.previewActive(),false);
});

test('a slow older range cannot delay either edge of an approval or replace a newer page',async()=>{
 const {ChatTimelineSync}=syncProjection(),requests=[],states=[];
 let release;
 const older=new Promise(resolve=>{release=resolve;});
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{
   host:{},enabled:true,watching:()=>true,recoverConnection:async()=>true,
   ranges:new Map([['a',{start:'a',end:'b'}]]),
   async read(mode){requests.push(mode);return mode==='range'?older:{requests:states.length?[]:['approval']};},
   mergeRecent(page){states.push(page.requests);this.recent=[];},
   accept(){states.push('stale');}
 });
 const first=sync.readChange();
 await new Promise(setImmediate);
 const second=sync.readChange();
 await new Promise(setImmediate);
 release({rows:[]});
 await Promise.all([first,second]);
 await new Promise(setImmediate);
 assert.deepEqual(states,[['approval'],[]]);
 assert.deepEqual(requests,['recent','range','recent']);
});

test('process pages paint together without delaying or replaying a request update',async()=>{
 const {ChatTimelineSync,window}=syncProjection(),frames=[],renders=[];
 window.requestAnimationFrame=callback=>frames.push(callback);
 let active=true;
 const groups=new Map(['one','two','three'].map(key=>[key,{cursor:key,turnId:'turn',rows:[],version:'1'}]));
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},files:new Map(),turns:new Map(),processes:groups,
  active:()=>active,read:async(_mode,{key})=>({rows:[{key}]}),project:()=>[...groups.values()].flatMap(group=>group.rows),
  host:{renderSync:page=>renders.push([page.process,page.rows.length])}});
 await Promise.all(['one','two'].map(key=>sync.readProcess(key,'recent')));
 assert.equal(frames.length,1);assert.equal(renders.length,0);
 frames.shift()();assert.deepEqual(renders,[[true,2]]);
 await sync.readProcess('three','recent');
 sync.paint({history:false});assert.deepEqual(renders.at(-1),[undefined,3]);
 frames.shift()();assert.equal(renders.length,2);
 await sync.readProcess('two','recent');active=false;
 frames.shift()();assert.equal(renders.length,2);
});

test('outer reading anchors skip rows clipped by a short scrolled process window',()=>{
 const context=vm.createContext({window:{},document:{}});
 vm.runInContext(fs.readFileSync('web/features/chat/activity.js','utf8'),context);
 const viewport={getBoundingClientRect:()=>({top:90,bottom:580})};
 const group=(top,bottom)=>({__body:{getBoundingClientRect:()=>({top,bottom})}});
 const row=(key,top,bottom,owner)=>({dataset:{key},__chatProcessGroup:owner,getBoundingClientRect:()=>({top,bottom})});
 const offscreen=group(-100,30),partial=group(105,260);
 const rows=[row('hidden-below',90,130,offscreen),row('hidden-above',65,103,partial),row('visible',105,125,partial),row('answer',291,352)];
 const container={__chatGroups:new Map(),querySelectorAll:()=>rows};
 const anchor=context.captureChatScrollAnchor(viewport,container);
 assert.equal(anchor.key,'visible');assert.equal(anchor.offset,15);
});

test('a step under the pinned clock cannot drag the visible reply away during backfill',()=>{
 const context=vm.createContext({window:{},document:{}});
 vm.runInContext(fs.readFileSync('web/features/chat/activity.js','utf8'),context);
 const viewport={scrollTop:620,getBoundingClientRect:()=>({top:90,bottom:580})};
 const clock={getBoundingClientRect:()=>({top:98,bottom:132})};
 const row=(key,top,bottom)=>({dataset:{key},getBoundingClientRect:()=>({top,bottom})});
 const steps=[row('prior-process',86,108),row('reading',145,192)];
 const container={__chatGroups:new Map(),querySelector:()=>clock,querySelectorAll:()=>steps};
 const anchor=context.captureChatScrollAnchor(viewport,container);
 const next={...steps[1],getBoundingClientRect:()=>({top:565,bottom:612})};
 context.restoreChatScrollAnchor(viewport,anchor.key==='reading'?next:steps[0],anchor);
 assert.equal(viewport.scrollTop,1040);
});

test('wide background groups share two slots, manual disclosure bypasses the queue and closed groups stay closed',async()=>{
 const {ChatTimelineSync}=syncProjection(),pending=[],started=[];
 const groups=new Map(Array.from({length:32},(_,i)=>[i,{version:1,turnId:i}]));
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{host:{compact:false},active:()=>true,processes:groups,turns:new Map(),
   fillProcess:async key=>started.push(key),readProcess:key=>new Promise(done=>{started.push(key);pending.push(done);})});
 sync.refreshRunning();
 assert.deepEqual(started,[0,1]);
 sync.disclosure(2,true,false);sync.disclosure(3,false);sync.disclosure(4,true);
 assert.deepEqual(started,[0,1,4]);
 pending.shift()();await new Promise(setImmediate);
 assert.deepEqual(started,[0,1,4,2,5]);
 sync.clearWindow=ChatTimelineSync.prototype.clearWindow;
 Object.assign(sync,{files:new Map(),ranges:new Map()});sync.clearWindow();
 for(const done of pending)done();await new Promise(setImmediate);
 assert.equal(started.length,5);
});

function processScreen(){
 const {ChatTimelineSync,window,document}=syncProjection(),viewport=new EventTarget(),frames=[],renders=[];
 for(const target of [window,document]){
  const events=new EventTarget();
  for(const name of ['addEventListener','removeEventListener','dispatchEvent'])target[name]=events[name].bind(events);
 }
 viewport.clientWidth=320;
 window.requestAnimationFrame=fn=>frames.push(fn);
 const host={abort:new AbortController(),active:()=>true,viewport,renderSync(page){renders.push(page);if(page.cached!==undefined)this.cached=page.cached;}};
 const sync=new ChatTimelineSync({host,target:{}});
 const fire=(target,type,fields)=>target.dispatchEvent(Object.assign(new Event(type),fields));
 return {sync,host,viewport,window,document,renders,fire,flush:()=>frames.splice(0).forEach(callback=>callback())};
}

test('only an explicit expansion survives cached hydration with priority and a new live cursor',async()=>{
 const {sync}=processScreen(),started=[];
 const turns=['a','b','c','d'].map(id=>({id,status:'completed',processes:[{key:id,processCursor:'live-'+id,version:2}]}));
 const rows=turns.map(({id})=>({key:id,turnId:id,kind:'processPage',role:'activity'}));
 sync.accept({index:rows,rows,turns},{cached:true});
 for(const {id} of turns)sync.disclosure(id,true,id==='d');
 await new Promise(setImmediate);
 sync.read=(_mode,query)=>new Promise(()=>started.push(query.key));
 await sync.mergeRecent({index:rows,rows,turns},'manual');
 assert.deepEqual(started,['live-a','live-b','live-d']);
 assert.equal(sync.processes.get('d').manualOpen,true);
 assert.ok(!sync.processes.get('c').manualOpen);
 sync.dispose();
});

test('a hidden process queue and a suspended frame resume once, and never after disposal',async()=>{
 const {sync,document,fire,flush,renders}=processScreen(),started=[];
 sync.fillProcess=async key=>{started.push(key);sync.processes.get(key).loadedVersion=1;};
 sync.paintProcess();
 document.hidden=true;fire(document,'visibilitychange');
 const group={turnId:'t',version:1,cursor:'p',open:true};
 sync.processes.set('p',group);sync.queueProcess('p',group);
 flush();assert.deepEqual(started,[]);assert.equal(renders.length,0);
 document.hidden=false;fire(document,'visibilitychange');flush();
 assert.deepEqual(started,['p']);assert.equal(renders.length,1);
 sync.paintProcess();sync.dispose();fire(document,'visibilitychange');flush();
 assert.equal(renders.length,1);
});

test('only a primary scrollbar drag holds process paints and a normal page always wins',()=>{
 const {sync,window,viewport,fire,flush,renders}=processScreen();
 const start=button=>fire(viewport,'pointerdown',{button,offsetX:323});
 start(2);sync.paintProcess();flush();assert.equal(renders.length,1);
 start(0);sync.paintProcess();flush();assert.equal(renders.length,1);
 fire(window,'pointermove',{buttons:0});flush();assert.equal(renders.length,2);
 start(0);sync.paintProcess();fire(window,'blur');flush();assert.equal(renders.length,3);
 start(0);sync.paintProcess();sync.paint({history:true});fire(window,'pointerup');flush();
 assert.equal(renders.length,4);assert.equal(renders.at(-1).history,true);
 sync.dispose();
});

test('live commentary-to-final promotion deduplicates immediately and cleans vanished process page',async()=>{
 const {ChatTimelineSync}=syncProjection(),frames=[];
 const host={renderSync(page){this.cached=page.cached;frames.push(page.rows.map(row=>[row.key,row.phase||row.kind||'']));}};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},host,rows:[],turns:new Map(),processes:new Map(),files:new Map(),ranges:new Map(),active:()=>true,refreshRunning(){}});
 const oldQ={key:'old-q',role:'user',turnId:'old',order:0,text:'Old'};
 const q={key:'q',role:'user',originalQuestion:true,turnId:'live',order:1,text:'Ask'};
 const p={key:'proc',role:'activity',kind:'processPage',turnId:'live',order:2};
 const tool={key:'tool',role:'activity',kind:'commandExecution',turnId:'live',order:0,text:'ls'};
 const commentary={key:'ans',role:'assistant',phase:'commentary',turnId:'live',order:1,text:'Reply',version:'v1'};
 const finalRow={key:'ans',role:'assistant',phase:'final_answer',turnId:'live',order:3,text:'Reply',version:'v2'};

 // Seed older history + active process containing commentary answer 'ans'.
 sync.accept({index:[oldQ,q,p],rows:[oldQ,q,p],turns:[{id:'old',status:'completed'},{id:'live',status:'inProgress',processes:[{key:'proc',processCursor:'proc',version:'p1'}]}],hasMore:false});
 sync.processes.get('proc').rows=[tool,commentary];
 assert.deepEqual(sync.project().filter(r=>r.key==='ans').length,1);

 // Case 1: 'proc' still exists with 'tool', while 'ans' promotes to top-level final_answer.
 sync.accept({index:[q,p,finalRow],rows:[q,p,finalRow],turns:[{id:'live',status:'completed',processes:[{key:'proc',processCursor:'proc',version:'p2'}]}],hasMore:true,before:'q'});
 const frameAfterPromote=frames.at(-1);
 assert.equal(frameAfterPromote.filter(([k])=>k==='ans').length,1);
 assert.equal(frameAfterPromote.find(([k])=>k==='ans')[1],'final_answer');
 assert.ok(frameAfterPromote.some(([k])=>k==='old-q'),'older loaded history before page.before stays intact');
 assert.ok(!sync.processes.get('proc').rows.some(r=>r.key==='ans'),'stale commentary copy stripped from group.rows immediately');

 // Subsequent readProcess without deleted still prunes vanished tail row on authoritative recent page.
 sync.processes.get('proc').rows=[tool,{key:'stale-tail',role:'activity',turnId:'live',order:2,text:'gone'}];
 sync.read=async()=>({index:[tool],rows:[tool],previous:null,next:null,deleted:[]});
 await sync.readProcess('proc','recent');
 assert.deepEqual(Array.from(sync.processes.get('proc').rows,r=>r.key),['tool']);

 // Case 2: 'proc' vanishes completely from authoritative recent tail (e.g., turn only had 'ans').
 sync.accept({index:[q,finalRow],rows:[q,finalRow],turns:[{id:'live',status:'completed',processes:[]}],hasMore:true,before:'q'});
 assert.ok(!sync.rows.some(r=>r.key==='proc'),'vanished processPage pruned from this.rows');
 assert.ok(!sync.processes.has('proc'),'vanished process removed from this.processes');
 assert.ok(sync.rows.some(r=>r.key==='old-q'),'older history before page.before still preserved');
});

test('live unphased streaming reply moving into commentary removes stale top-level duplicate',()=>{
 const {ChatTimelineSync}=syncProjection(),frames=[];
 const host={renderSync(page){this.cached=page.cached;frames.push(page.rows.map(row=>row.key));}};
 const sync=Object.assign(Object.create(ChatTimelineSync.prototype),{target:{},host,rows:[],turns:new Map(),processes:new Map(),files:new Map(),ranges:new Map(),active:()=>true,refreshRunning(){}});
 const q={key:'q',role:'user',originalQuestion:true,turnId:'live',order:0,text:'Ask'};
 const streaming={key:'ans',role:'assistant',turnId:'live',order:1,text:'Checking...',version:'v1'};
 const p={key:'proc',role:'activity',kind:'processPage',turnId:'live',order:1};
 const commentary={key:'ans',role:'assistant',phase:'commentary',turnId:'live',order:0,text:'Checking...',version:'v2'};

 sync.accept({index:[q,streaming],rows:[q,streaming],turns:[{id:'live',status:'inProgress',processes:[]}],hasMore:false});
 assert.deepEqual(Array.from(frames.at(-1)),['q','ans']);

 // Model later attaches a tool call, moving 'ans' back inside processPage 'proc' as commentary.
 sync.accept({index:[q,p],rows:[q,p],turns:[{id:'live',status:'inProgress',processes:[{key:'proc',processCursor:'proc',version:'p1'}]}],hasMore:false});
 sync.processes.get('proc').rows=[commentary];
 assert.deepEqual(Array.from(sync.rows,r=>r.key),['q','proc']);
 assert.equal(sync.project().filter(r=>r.key==='ans').length,1);
});

test('an unfinished matching body preserves a reading position only until scroll, edit or completion',()=>{
 const ctx=vm.createContext({window:{},document:{},requestAnimationFrame:callback=>callback()});
 vm.runInContext(fs.readFileSync('web/features/chat/activity.js','utf8'),ctx);
 vm.runInContext(source,ctx);
 const viewport={clientHeight:500,scrollTop:0,getBoundingClientRect:()=>({top:0,bottom:500})};
 const runs=[],row={version:'v1',truncated:true},node={dataset:{key:'reply'},__chatMessage:row,__replyDisplay:{},
  querySelectorAll:()=>runs,getBoundingClientRect:()=>({top:-viewport.scrollTop,bottom:20000-viewport.scrollTop,height:20000})};
 const view=Object.assign(vm.runInContext('Object.create(ChatTimeline.prototype)',ctx),{
  abort:new AbortController(),viewport,container:{children:[node]},findNode:()=>node});
 const anchor={key:'reply',version:'v1',offset:-9000,run:1,runOffset:-5};
 view.restore(anchor);assert.equal(view.capture(),anchor);assert.equal(viewport.scrollTop,0);
 viewport.scrollTop=100;assert.equal(view.capture().run,undefined);
 view.restore(anchor);row.version='v2';view.restore(anchor);assert.equal(view.pendingRun,null);
 row.version='v1';node.__replyDisplay.complete=true;view.restore(anchor);assert.equal(view.pendingRun,null);
 runs.push(...[0,7000].map(top=>({getBoundingClientRect:()=>({top:top-viewport.scrollTop,bottom:top+7000-viewport.scrollTop})})));
 view.restore(anchor);assert.equal(viewport.scrollTop,7005);assert.equal(view.capture().run,1);
});
