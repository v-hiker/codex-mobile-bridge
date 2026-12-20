'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),{webcrypto}=require('node:crypto');

function makeContext(){
  const listeners={},documentListeners=new Map(),storage=new Map(),sessionStore=new Map();
  let document;
  class Node {
    constructor(tag='div'){
      this.nodeType=tag==='#text'?3:1;this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;
      this.dataset={};this.attributes={};this.hidden=false;this.disabled=false;this.value='';this.className='';
      this._text='';this.style={setProperty(){}};this.scrollHeight=100;this.scrollTop=0;this.scrollLeft=0;
      this.clientHeight=100;this.clientWidth=390;this.open=false;this.options=this.children;this.inert=false;
      this.classList={
        contains:n=>this.className.split(' ').includes(n),
        add:(...ns)=>this.className=[...new Set([...this.className.split(' ').filter(Boolean),...ns])].join(' '),
        remove:(...ns)=>this.className=this.className.split(' ').filter(n=>!ns.includes(n)).join(' '),
        toggle:(n,v)=>{v=v??!this.classList.contains(n);this.classList[v?'add':'remove'](n);return v;}
      };
    }
    get textContent(){return this._text+this.children.map(n=>n.textContent).join('');}
    set textContent(v){this._text=String(v??'');this.children=[];this.options=this.children;}
    getBoundingClientRect(){return {width:this.clientWidth,height:this.open?this.scrollHeight:28,top:this._top??0,bottom:(this._top??0)+(this.open?this.scrollHeight:28)};}
    get ownerDocument(){return document;}
    get firstElementChild(){return this.children[0];}
    get firstChild(){return this.children[0]||null;}
    get nextSibling(){return this.parentElement?.children[this.parentElement.children.indexOf(this)+1]||null;}
    get lastChild(){return this.children.at(-1);}
    get childNodes(){return this.children;}
    get isConnected(){return !!this.parentElement;}
    append(...nodes){for(let n of nodes){if(typeof n==='string')n=document.createTextNode(n);n.remove();n.parentElement=this;this.children.push(n);}}
    prepend(...nodes){for(const n of [...nodes].reverse()){n.remove();n.parentElement=this;this.children.unshift(n);}}
    replaceChildren(...nodes){for(const n of this.children)n.parentElement=null;this.children=[];this.options=this.children;this._text='';this.append(...nodes);}
    remove(){if(this.parentElement){const p=this.parentElement;p.children.splice(p.children.indexOf(this),1);this.parentElement=null;}}
    after(...nodes){const p=this.parentElement;if(!p)return;let i=p.children.indexOf(this)+1;for(const n of nodes){n.remove();n.parentElement=p;p.children.splice(i++,0,n);}}
    insertBefore(n,next){n.remove();n.parentElement=this;const i=this.children.indexOf(next);this.children.splice(i<0?this.children.length:i,0,n);}
    add(option){this.append(option);if(this.children.length===1)this.value=option.value;}
    setAttribute(k,v){this.attributes[k]=String(v);if(k==='class')this.className=v;if(k.startsWith('data-'))this.dataset[k.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]=v;}
    getAttribute(k){return this.attributes[k];}
    removeAttribute(k){delete this.attributes[k];}
    addEventListener(type,fn){
      this['_listeners']||={};this['_listeners'][type]||=[];this['_listeners'][type].push(fn);
      this['on'+type]=fn;
    }
    removeEventListener(type,fn){if(this['on'+type]===fn)this['on'+type]=null;}
    dispatchEvent(event){
      const list=this['_listeners']?.[event.type]||[];
      for(const fn of list)fn(event);
    }
    matches(selector){
      return selector.split(',').some(s=>{
        s=s.trim();
        if(!s)return false;
        if(s.startsWith(':scope > '))s=s.slice(9);
        if(s==='input:checked')return this.tagName==='INPUT'&&this.checked;
        if(s.includes(':not('))return false;
        if(s.startsWith('.'))return s.slice(1).split('.').every(name=>this.classList.contains(name));
        if(s.startsWith('#'))return this.id===s.slice(1);
        const attr=s.match(/^\[([^=\]]+)(?:="?([^"\]]+)"?)?\]$/);
        if(attr){
          const value=attr[1].startsWith('data-')?this.dataset[attr[1].slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]:this.attributes[attr[1]];
          return attr[2]===undefined?value!==undefined:value===attr[2];
        }
        return this.tagName===s.toUpperCase();
      });
    }
    closest(selector){return this.matches(selector)?this:this.parentElement?.closest(selector)||null;}
    querySelectorAll(selector){return this.children.flatMap(n=>[...(n.matches(selector)?[n]:[]),...n.querySelectorAll(selector)]);}
    querySelector(selector){
      if(selector.startsWith(':scope > ')){
        const tag=selector.slice(9).trim();
        return this.children.find(n=>n.matches(tag))||null;
      }
      return this.querySelectorAll(selector)[0]||null;
    }
    focus(){}
    click(){return this.onclick?.({preventDefault(){},target:this});}
    contains(n){return n===this||this.children.some(c=>c.contains(n));}
  }
  document={
    body:new Node('body'),
    documentElement:new Node('html'),
    hidden:false,
    activeElement:null,
    getSelection:()=>null,
    createElement:tag=>new Node(tag),
    createElementNS:(_,tag)=>new Node(tag),
    createTextNode:text=>{const n=new Node('#text');n.textContent=text;return n;},
    querySelectorAll:s=>document.body.querySelectorAll(s),
    querySelector:s=>document.body.querySelector(s),
    getElementById:id=>document.body.querySelector('#'+id),
    addEventListener(type,fn){if(!documentListeners.has(type))documentListeners.set(type,new Set());documentListeners.get(type).add(fn);},
    removeEventListener:(type,fn)=>documentListeners.get(type)?.delete(fn),
    dispatchEvent:event=>{for(const fn of documentListeners.get(event.type)||[])fn(event);}
  };
  const root=new Node('div');root.className='app';document.body.append(root);
  const select=new Node('select');
  const handler=async url=>url.includes('/detail')
    ? {connected:true,session:{id:'a',title:'Antigravity Chat',status:'idle',capabilities:{send:true}},messages:[]}
    : {connected:true,sessions:[{id:'a',title:'Antigravity Chat'}]};
  const context=vm.createContext({
    ComposerToolbar:class{addChoices(){return [];}requestSync(){}resizeInput(){}actionMode(){return 'send';}constructor({input,controls}){this.input=input;this.controls=controls;}sync(){}setCollapsed(){}anchor(id){return this.controls[id];}},
    document,
    window:{addEventListener:(type,fn)=>listeners['window:'+type]=fn,removeEventListener(){},dispatchEvent(){}},
    navigator:{},location:{pathname:'/'},history:{replaceState(){}},
    matchMedia:()=>({matches:false}),
    localStorage:{get length(){return storage.size;},key:i=>[...storage.keys()][i],getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    sessionStorage:{get length(){return sessionStore.size;},key:i=>[...sessionStore.keys()][i],getItem:k=>sessionStore.get(k),setItem:(k,v)=>sessionStore.set(k,v),removeItem:k=>sessionStore.delete(k)},
    crypto:{getRandomValues:array=>webcrypto.getRandomValues(array)},Uint8Array,TextEncoder,
    Option:class extends Node{constructor(text,value){super('option');this.textContent=text;this.value=value;this.setAttribute('value',value);}},
    ResizeObserver:class{observe(){}},
    MutationObserver:class{observe(){}},
    AbortController,URLSearchParams,
    requestAnimationFrame:fn=>fn(),cancelAnimationFrame(){},
    getComputedStyle:()=>({getPropertyValue:()=>8,overflowY:'visible',paddingTop:'0'}),
    setTimeout(){return 1;},clearTimeout(){},
    renderMarkdown:(node,text)=>node.textContent=text,
    CustomEvent:class{constructor(type,options){this.type=type;Object.assign(this,options);}}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../web/shell/app.js'),'utf8').match(/^function uuid\(\).*$/m)[0],context);
  for(const file of ['web/shared/interface-icons.js','web/layouts/viewport.js','web/features/chat/activity.js','web/shared/process-icons.js','web/features/chat/activity-icons.js','web/features/chat/turn-presentation.js','web/features/chat/approval-ui.js','web/features/chat/composer-drafts.js','web/features/chat/composer-quotes.js','web/features/chat/attachments.js','web/shared/i18n-en.js','web/shared/i18n.js','web/features/accounts/quota-display.js','web/features/clients/client-lifecycle.js','web/features/chat/message-actions.js','web/shared/composer-icons.js','web/features/chat/permissions.js','web/features/chat/modes.js','web/shared/splitter.js','web/features/workspace/workbench.js','web/features/chat/reading-state.js','web/features/chat/list-sync.js','web/shared/creation-model-picker.js','web/features/clients/desktop-sessions.js']){
    vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),context);
  }
  require('./fixtures/codex-entry-predicates.cjs')(context);
  const View=vm.runInContext('DesktopSessionsView',context);
  const view=new View({root,select,request:(url,body)=>handler(url,body),notify(){},onSelect(){},csrf:()=>'csrf',onUnauthorized(){}});
  return {context,view,document,Node};
}

test('internal Antigravity steps are hidden by default and empty groups collapse',async()=>{
  const {view,document}=makeContext();
  await view.choose('antigravity');
  await view.open('a');
  const turn={turnId:'t1',turnStatus:'inProgress'};
  const messages=[
    {id:'u1',role:'user',text:'检查布局',...turn},
    {id:'sys1',role:'activity',kind:'context',activityType:'context',title:'系统消息',text:'The following is a <SYSTEM_MESSAGE>\nHook context\n</SYSTEM_MESSAGE>',...turn},
    {id:'chk1',role:'activity',title:'检查点',activityType:'checkpoint',text:'checkpoint',...turn},
    {id:'foc1',role:'activity',toolName:'update_focus',title:'Focus: Inspecting UI',text:'Inspecting UI',...turn},
    {id:'stp1',role:'activity',toolName:'update_steps',title:'Updated steps (1/3)',text:'[x] One',...turn},
    {id:'thk1',role:'reasoning',title:'思考',text:'**First inspect** how disclosures work\nSecond line',...turn},
    {id:'ctx_other',role:'activity',kind:'context',title:'上下文',text:'Visible native context',...turn},
  ];
  view.renderMessages(messages);
  assert.equal(view.messageNode('sys1').hidden,true);
  assert.equal(view.messageNode('chk1').hidden,true);
  assert.equal(view.messageNode('foc1').hidden,true);
  assert.equal(view.messageNode('stp1').hidden,true);
  assert.equal(view.messageNode('thk1').hidden,false);
  assert.equal(view.messageNode('ctx_other').hidden,false);

  // Groups containing ONLY hidden internal rows become hidden themselves.
  const onlyInternal=[
    {id:'u1',role:'user',text:'Only internal',...turn},
    {id:'sys_only',role:'activity',kind:'context',activityType:'context',title:'系统消息',text:'Internal',...turn},
  ];
  view.renderMessages(onlyInternal);
  const emptyGroup=view.messageList.children.find(n=>n.classList.contains('chat-process-group'));
  assert.equal(emptyGroup.hidden,true);

  // Turning on data-show-system-activity reveals them cleanly.
  document.documentElement.dataset.showSystemActivity='true';
  view.renderMessages(messages);
  assert.equal(view.messageNode('sys1').hidden,false);
  assert.equal(view.messageNode('chk1').hidden,false);
  assert.equal(view.messageNode('foc1').hidden,false);
  assert.equal(view.messageNode('stp1').hidden,false);
});

test('activity labels suppress raw JSON and duplicate prefixes, and reasoning shows clean inline preview',()=>{
  const {context}=makeContext();
  const label=vm.runInContext('chatActivityLabel',context);
  const render=vm.runInContext('renderChatActivityLabel',context);
  assert.equal(label({role:'activity',title:'Read model.py',toolName:'read_file',text:'{"Path":"/a/model.py"}'}),'Read model.py');
  assert.equal(label({role:'activity',title:'MCP tool',toolName:'unknown_mcp',text:'{"foo": "bar"}'}),'MCP tool');
  assert.equal(label({role:'activity',title:'系统消息',activityType:'context',text:'The following is a <SYSTEM_MESSAGE>\nReal info\n</SYSTEM_MESSAGE>'}),'系统消息 Real info');

  const heading=context.document.createElement('summary');
  render(heading,{role:'reasoning',text:'### **Check** `scrollTop` anchor\nMore details'},'antigravity');
  assert.equal(heading.textContent,'思考摘要 · Check scrollTop anchor');
  assert.ok(heading.querySelector('.chat-activity-hint'));
});

test('chatSetDisclosure mounts lazy activity body before measuring scrollHeight and preserves closing target',()=>{
  const {context,document}=makeContext();
  const details=document.createElement('details');
  let loaded=false,measuredAtAnimate=0;
  details.scrollHeight=28;
  details.__loadActivityBody=()=>{loaded=true;details.scrollHeight=240;};
  const summary=document.createElement('summary');
  details.append(summary);
  details.animate=(frames)=>{
    measuredAtAnimate=parseFloat(frames[1].height);
    const anim={cancel(){},onfinish:null};
    return anim;
  };
  vm.runInContext('chatSetDisclosure',context)(details,true);
  assert.equal(loaded,true);
  assert.equal(measuredAtAnimate,240);

  // Now simulate initiating a close while animation is still active: captureChatActivityState must report open=false.
  vm.runInContext('chatSetDisclosure',context)(details,false);
  const captured=vm.runInContext('captureChatActivityState',context)(details);
  assert.equal(captured.open,false);

  // Closing an already-closed details must be a no-op without calling animate.
  details.open=false;
  details.__disclosureAnimation=null;
  let animated=false;
  details.animate=()=>{animated=true;return {};};
  vm.runInContext('chatSetDisclosure',context)(details,false);
  assert.equal(animated,false);
});

test('group toggle click locks reading anchor and sessionFiles changes do not rebuild unchanged activity DOM',async()=>{
  const {view}=makeContext();
  await view.choose('antigravity');
  await view.open('a');
  view.conversation.clientWidth=390;
  view.messages.clientWidth=390;
  view.messages.scrollTop=300;
  view.reading={top:300,following:true};
  const turn={turnId:'t1',turnStatus:'inProgress'};
  const msgs=[
    {id:'thk1',role:'reasoning',title:'思考',text:'Step 1',...turn},
    {id:'cmd1',role:'activity',title:'Ran test',toolName:'run_command',text:'$ npm test',...turn},
    {id:'ans1',role:'assistant',phase:'final_answer',text:'Done',...turn},
  ];
  view.sessionFiles=[{id:'f1',path:'a.js'}];
  view.renderMessages(msgs);
  const thkNode=view.messageNode('thk1');
  const group=view.messageList.children.find(n=>n.classList.contains('chat-process-group'));
  assert.ok(group);

  // Clicking the group toggle must switch following=false and anchor the group.
  const toggle=group.querySelector('.chat-process-group-toggle');
  view.messages.dispatchEvent({type:'click',target:toggle});
  assert.equal(view.reading.following,false);
  assert.equal(view.reading.anchor.key,group.dataset.key);

  // Updating sessionFiles must NOT rebuild the cached activity DOM node.
  view.sessionFiles=[{id:'f1',path:'a.js'},{id:'f2',path:'b.js'}];
  view.renderMessages(msgs);
  assert.equal(view.messageNode('thk1'),thkNode);
});

test('multi-phase running turns collapse superseded process groups while keeping latest active phase open',async()=>{
  const {view}=makeContext();
  await view.choose('antigravity');
  await view.open('a');
  view.conversation.clientWidth=390;
  view.messages.clientWidth=390;
  const turn={turnId:'t1',turnStatus:'inProgress'};
  const msgs=[
    {id:'u1',role:'user',text:'检查并重构',...turn},
    {id:'r1',role:'reasoning',title:'思考',text:'Phase 1 thinking',...turn},
    {id:'c1',role:'activity',title:'Read a.js',toolName:'read_file',text:'a.js',...turn},
    {id:'p1',role:'assistant',phase:'commentary',text:'我先核对调用链。',...turn},
    {id:'r2',role:'reasoning',title:'思考',text:'Phase 2 thinking',...turn},
    {id:'c2',role:'activity',title:'Read b.js',toolName:'read_file',text:'b.js',...turn},
  ];
  view.renderMessages(msgs);
  const groups=view.messageList.children.filter(n=>n.classList.contains('chat-process-group')&&!n.classList.contains('is-prose'));
  assert.equal(groups.length,2);
  assert.equal(groups[0].__open,false);
  assert.equal(groups[0].classList.contains('is-closed'),true);
  assert.equal(groups[1].__open,true);
  assert.equal(groups[1].classList.contains('is-closed'),false);

  // Manual toggle on an earlier group is retained across live updates.
  groups[0].querySelector('.chat-process-group-toggle').click();
  assert.equal(groups[0].__open,true);
  view.renderMessages([...msgs,{id:'c3',role:'activity',title:'Read c.js',toolName:'read_file',text:'c.js',...turn}]);
  const updated=view.messageList.children.filter(n=>n.classList.contains('chat-process-group')&&!n.classList.contains('is-prose'));
  assert.equal(updated[0].__open,true);
  assert.equal(updated[1].__open,true);
});

test('renderLiveProgress displays phased checklist when active and hides when idle or switching chats',async()=>{
  const {view}=makeContext();
  await view.choose('antigravity');
  await view.open('a');
  const activeDetail={
    connected:true,
    session:{
      id:'a',title:'Antigravity Chat',status:'active',capabilities:{send:true},
      liveProgress:{
        focus:'Patching mobile progress strip',
        steps:[
          {title:'Inspect codebase',status:'done'},
          {title:'Implement UI',status:'in_progress'},
          {title:'Build package',status:'pending'},
        ],
      },
    },
    messages:[],
  };
  view.applyDetail(activeDetail);
  assert.equal(view.liveProgressStrip.hidden,false);
  assert.equal(view.liveProgressStrip.querySelector('.ds-live-progress-focus').textContent,'Patching mobile progress strip');
  assert.equal(view.liveProgressStrip.querySelector('.ds-live-progress-count').textContent,'1/3');
  assert.equal(view.liveProgressStrip.querySelector('.ds-live-progress-fill').style.width,'33%');

  const details=view.liveProgressStrip.querySelector('details');
  details.open=true;
  view.applyDetail({
    ...activeDetail,
    session:{
      ...activeDetail.session,
      liveProgress:{
        focus:'Running verification tests',
        steps:[
          {title:'Inspect codebase',status:'done'},
          {title:'Implement UI',status:'done'},
          {title:'Build package',status:'in_progress'},
        ],
      },
    },
  });
  assert.equal(view.liveProgressStrip.querySelector('details').open,true);
  assert.equal(view.liveProgressStrip.querySelector('.ds-live-progress-count').textContent,'2/3');

  // Transitioning to idle hides the strip.
  view.applyDetail({connected:true,session:{id:'a',title:'Antigravity Chat',status:'idle',capabilities:{send:true}},messages:[]});
  assert.equal(view.liveProgressStrip.hidden,true);
});

test('running step labels use present tense, chatLatestLiveActivity tracks active focus, and ChatReadingFeedback sets loading state',()=>{
  const {context:ctx}=makeContext();
  const root=ctx.document.createElement('div');
  const fb=ctx.window.BridgeChatReading.feedback({viewport:root,hasContent:()=>true,retry(){}});
  fb.state='loading';fb.render();
  assert.equal(fb.root.dataset.state,'loading');
  fb.finish();
  assert.equal(fb.root.dataset.state,undefined);

  assert.equal(ctx.chatRowRunning({status:'RUNNING'}),true);
  assert.equal(ctx.chatRowRunning({status:'completed'}),false);
  assert.equal(ctx.chatActivityLabel({role:'activity',kind:'commandExecution',status:'RUNNING',text:'npm test'}),'正在运行 npm test');
  assert.equal(ctx.chatActivityLabel({role:'activity',kind:'fileChange',status:'inProgress',text:'app.js'}),'正在编辑 app.js');

  const live=ctx.chatLatestLiveActivity([
    {role:'user',turnId:'t1',turnStatus:'inProgress',text:'hi'},
    {role:'activity',turnId:'t1',turnStatus:'inProgress',kind:'commandExecution',status:'RUNNING',text:'pytest -q'},
  ]);
  assert.equal(live,'正在运行 pytest -q');
  assert.equal(ctx.chatLatestLiveActivity([{role:'assistant',turnId:'t0',turnStatus:'completed',text:'done'}]),'');
});

test('chatSetDisclosure collapses a stuck summary synchronously and keeps it anchored at targetTop',()=>{
  const {context,document}=makeContext();
  const body=document.createElement('div');
  body.className='chat-process-group-body';
  body.scrollTop=600;body.scrollHeight=1600;body.clientHeight=300;
  const details=document.createElement('details');
  details.className='activity';
  details.open=true;
  details.scrollHeight=1200;
  const summary=document.createElement('summary');
  summary.className='is-stuck';
  details.append(summary);
  body.append(details);
  // Before collapse: details started 480px above viewport, summary pinned at top=100.
  details.getBoundingClientRect=()=>({top:details.open?100-480:100-480,height:details.open?1200:36,bottom:details.open?820:100-444});
  summary.getBoundingClientRect=()=>({top:100,height:36,bottom:136});
  let animated=false;
  details.animate=()=>{animated=true;return {cancel(){},onfinish:null};};
  context.getComputedStyle=el=>({overflowY:el===body?'auto':'visible'});

  vm.runInContext('chatSetDisclosure',context)(details,false);
  assert.equal(details.open,false);
  assert.equal(animated,false);
  assert.equal(summary.classList.contains('is-stuck'),false);
  assert.equal(body.scrollTop,120);
});

test('stuck process group toggle collapses instantly and restores timeline scroll position',()=>{
  const {context,document}=makeContext();
  const rafQueue=[];
  context.requestAnimationFrame=fn=>rafQueue.push(fn);
  const viewport=document.createElement('div');
  viewport.className='timeline';
  viewport.scrollTop=700;viewport.scrollHeight=2000;viewport.clientHeight=500;
  const container=document.createElement('div');
  viewport.append(container);
  const step1=document.createElement('details');step1.dataset.key='s1';step1.__chatMessage={role:'activity',turnId:'t1'};
  const step2=document.createElement('details');step2.dataset.key='s2';step2.__chatMessage={role:'activity',turnId:'t1'};
  const grouped=context.groupChatProcessNodes(container,[step1,step2],{compact:true});
  const group=grouped[0];
  container.append(group);
  const toggle=group.querySelector('.chat-process-group-toggle');
  toggle.classList.add('is-stuck');
  group.getBoundingClientRect=()=>({top:group.classList.contains('is-closed')?-300:-300,height:group.classList.contains('is-closed')?38:900,bottom:600});
  toggle.getBoundingClientRect=()=>({top:80,height:38,bottom:118});

  toggle.click();
  assert.equal(group.__open,false);
  assert.equal(group.classList.contains('is-closed'),true);
  assert.equal(group.classList.contains('is-instant-collapse'),true);
  assert.equal(toggle.classList.contains('is-stuck'),false);
  assert.equal(viewport.scrollTop,320);
  while(rafQueue.length)rafQueue.shift()();
  assert.equal(group.classList.contains('is-instant-collapse'),false);
});

test('captureChatDisclosureAnchor tracks stuck headers and maps inner scroll steps to their group',()=>{
  const {context}=makeContext();
  const viewport={getBoundingClientRect:()=>({top:60,bottom:600})};
  const body={scrollHeight:900,clientHeight:260};
  const group={
    dataset:{key:'process-group:s1'},
    classList:{contains:()=>false},
    __body:body,
    __toggle:{getBoundingClientRect:()=>({top:64,bottom:102,height:38})},
    getBoundingClientRect:()=>({top:-200,bottom:400,height:600}),
  };
  const innerRow={
    dataset:{key:'s2'},
    getBoundingClientRect:()=>({top:180,bottom:216,height:36}),
  };
  const innerActivity={
    open:true,
    closest:sel=>sel==='.chat-process-group'?group:null,
    querySelector:()=>({getBoundingClientRect:()=>({top:180,bottom:216,height:36})}),
    getBoundingClientRect:()=>({top:180,bottom:216,height:36}),
  };
  // Inner scrolled group step anchors outer viewport to the group toggle offset.
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.captureChatDisclosureAnchor(viewport,{activity:innerActivity,row:innerRow}))),
    {key:'process-group:s1',offset:4}
  );
  // Clicking a stuck group toggle anchors to the pinned toggle position, not group top.
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.captureChatDisclosureAnchor(viewport,{groupToggle:group.__toggle,row:group}))),
    {key:'process-group:s1',offset:4}
  );
  // Single/full-height outer activity with a stuck summary anchors to the stuck summary.
  const outerActivity={
    open:true,
    closest:()=>({dataset:{key:'process-group:single'},__body:{scrollHeight:500,clientHeight:500}}),
    querySelector:()=>({getBoundingClientRect:()=>({top:72,bottom:108,height:36})}),
    getBoundingClientRect:()=>({top:-240,bottom:420,height:660}),
  };
  const outerRow={dataset:{key:'r1'},getBoundingClientRect:()=>({top:-240,bottom:420,height:660})};
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.captureChatDisclosureAnchor(viewport,{activity:outerActivity,row:outerRow}))),
    {key:'r1',offset:12}
  );
});

test('refreshChatStickyLocator scopes completed turn sticky headers, yields to inner headers, and offsets running locator',()=>{
  const makeClassList=(initial=[])=>{
    const set=new Set(initial);
    return {
      contains:k=>set.has(k),
      add:(...ks)=>ks.forEach(k=>set.add(k)),
      remove:(...ks)=>ks.forEach(k=>set.delete(k)),
      toggle:(k,v)=>{const next=v??!set.has(k);if(next)set.add(k);else set.delete(k);return next;},
    };
  };
  let rafQueue=[];
  const styleMap={};
  const makeNode=(rect,classes=[])=>({
    isConnected:true,hidden:false,style:{transform:'',setProperty(k,v){styleMap[k]=v;}},
    classList:makeClassList(classes),
    getBoundingClientRect:()=>rect,
  });
  let locatorRect={top:50,bottom:84,height:34};
  let groupRect={top:120,bottom:620,height:500};
  let toggleRect={top:120,bottom:158,height:38};
  let turnControlRect={top:50,bottom:86,height:36};
  const locator=makeNode(locatorRect,['chat-turn-locator']);
  locator.getBoundingClientRect=()=>locatorRect;
  const turnControl=makeNode(turnControlRect,['chat-turn-completion','is-open']);
  turnControl.getBoundingClientRect=()=>turnControlRect;
  const group=makeNode(groupRect,['chat-process-group']);
  group.getBoundingClientRect=()=>groupRect;
  group.__chatTurnControl=turnControl;
  group.__body=makeNode({top:160,bottom:620,height:460});
  const toggle=makeNode(toggleRect,['chat-process-group-toggle']);
  toggle.getBoundingClientRect=()=>toggleRect;
  toggle.closest=sel=>sel==='.chat-process-group'?group:null;
  turnControl.__chatProcessNodes=[group];

  let locators=[],toggles=[],summaries=[],turns=[];
  let scrollHandler=null;
  const viewport={
    scrollTop:200,clientTop:0,style:{setProperty(k,v){styleMap[k]=v;}},
    getBoundingClientRect:()=>({top:50,bottom:700,height:650}),
    addEventListener(type,fn){if(type==='scroll')scrollHandler=fn;},
    querySelectorAll(sel){
      if(sel==='.chat-turn-locator')return locators;
      if(sel.includes('.chat-process-group-toggle'))return toggles;
      if(sel.includes('.activity[open] > summary'))return summaries;
      if(sel.includes('.chat-turn-completion.is-open'))return turns;
      return [];
    },
  };
  const context=vm.createContext({
    window:{},document:{},
    getComputedStyle:el=>el===viewport?{paddingTop:'0px'}:el===group?{marginTop:'4px'}:el===group.__body?{overflowY:'visible'}:{top:'0px'},
    requestAnimationFrame:fn=>{rafQueue.push(fn);},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../web/features/chat/activity.js'),'utf8'),context);
  const flush=()=>{const list=rafQueue;rafQueue=[];for(const fn of list)fn();};

  // Phase 1: Completed turn in scope, inner toggle at its natural top below pinTop -> turnControl is stuck.
  // pinTop = 50, cRect.height = 36, spacing = 4 -> naturalTop = 88 - 4 - 36 = 48 <= 51.
  toggles=[toggle];turns=[turnControl];
  groupRect={top:88,bottom:568,height:480};toggleRect={top:88,bottom:126,height:38};
  context.refreshChatStickyLocator(viewport);flush();
  assert.equal(turnControl.classList.contains('is-stuck'),true);
  assert.equal(turnControl.classList.contains('is-yielded'),false);
  assert.equal(turnControl.classList.contains('is-sticky-released'),false);
  assert.equal(turnControl.style.transform,'');
  assert.equal(styleMap['--chat-sticky-top'],'0px');

  // Phase 1b: Approaching inner toggle pushes completed turn smoothly upward (70 - (50 + 36) = -16px).
  groupRect={top:70,bottom:550,height:480};toggleRect={top:70,bottom:108,height:38};
  scrollHandler();
  assert.equal(turnControl.classList.contains('is-stuck'),true);
  assert.equal(turnControl.classList.contains('is-yielded'),false);
  assert.equal(turnControl.style.transform,'translateY(-16px)');

  // Phase 2: Inner toggle sticks -> completed turn yields cleanly and hides.
  groupRect={top:-80,bottom:400,height:480};toggleRect={top:50,bottom:88,height:38};
  scrollHandler();
  assert.equal(toggle.classList.contains('is-stuck'),true);
  assert.equal(turnControl.classList.contains('is-yielded'),true);
  assert.equal(turnControl.classList.contains('is-stuck'),false);

  // Phase 3: Scrolled past last process node -> completed turn released.
  groupRect={top:-600,bottom:-40,height:560};toggleRect={top:-120,bottom:-82,height:38};
  scrollHandler();
  assert.equal(turnControl.classList.contains('is-sticky-released'),true);
  assert.equal(turnControl.classList.contains('is-stuck'),false);
  assert.equal(turnControl.classList.contains('is-yielded'),false);
  assert.equal(turnControl.style.transform,'');

  // Phase 4: Running locator stuck sets --chat-sticky-top = height + 4.
  locators=[locator];toggles=[];turns=[];
  locatorRect={top:50,bottom:84,height:34};
  scrollHandler();
  assert.equal(locator.classList.contains('is-stuck'),true);
  assert.equal(styleMap['--chat-sticky-top'],'38px');
});

test('chat-customization exposes --process-body-overflow visible when processHeight is unlimited',()=>{
  const src=fs.readFileSync(path.join(__dirname,'../web/features/settings/chat-customization.js'),'utf8');
  const prefsSrc=fs.readFileSync(path.join(__dirname,'../web/features/settings/chat-preferences.js'),'utf8');
  const props={};
  const surface={
    clientWidth:390,clientHeight:700,dataset:{},
    style:{setProperty(k,v){props[k]=v;}},
    querySelectorAll:()=>[],
  };
  let saved={chatLayouts:{narrow:{processHeight:0},wide:{processHeight:35}}};
  const doc={
    getElementById:()=>null,
    querySelectorAll:()=>[surface],
  };
  const context=vm.createContext({
    window:{},document:doc,innerWidth:390,
    BridgeI18n:{t:s=>s},
    BridgeLayout:{isCompactViewport:()=>true},
    BridgeAppearance:{get:()=>saved,commit(){},cancelPreview(){},preview(){}},
    ResizeObserver:class{observe(){}},
    matchMedia:()=>({matches:false}),
  });
  vm.runInContext(prefsSrc,context);
  vm.runInContext(src,context);
  assert.equal(surface.dataset.processHeight,'full');
  assert.equal(props['--process-body-overflow'],'visible');
  assert.equal(props['--process-max-height'],'none');

  saved={chatLayouts:{narrow:{processHeight:35},wide:{processHeight:35}}};
  context.window.BridgeChatCustomization.apply(saved);
  assert.equal(surface.dataset.processHeight,'limited');
  assert.equal(props['--process-body-overflow'],'auto');
  assert.equal(props['--process-max-height'],'35dvh');
});
