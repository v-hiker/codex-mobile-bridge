'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const root=path.resolve(__dirname,'../..');
const source=fs.readFileSync(path.join(root,'mobile/shared/web/mobile-ui.js'),'utf8');

function fixture(initialDialogs=[],frame=false){
  const prompts=[],observers=[],windowEvents={},documentEvents={};
  const dialogs=[...initialDialogs];
  let documentQueries=0;
  const app={hidden:false};
  const document={
    hidden:false,
    styleSheets:[{href:'https://gateway.test/style.css',cssRules:[],insertRule(){}}],
    documentElement:{classList:{contains:()=>false,add(){},toggle(){}}},
    getElementById:id=>id==='app'?app:null,
    querySelector:selector=>{
      if(selector!=='dialog[open]')return null;
      documentQueries++;
      return dialogs.find(dialog=>dialog.open)||null;
    },
    addEventListener:(name,listener)=>{documentEvents[name]=listener;}
  };
  const window={
    BridgeMobileStorage:{},
    prompt:(name,value)=>{prompts.push({name,value});return 'saved';},
    addEventListener:(name,listener)=>{windowEvents[name]=listener;}
  };
  window.top=frame?{}:window;
  class MutationObserver{
    constructor(callback){this.callback=callback;observers.push(this);}
    observe(target,options){this.target=target;this.options=options;}
  }
  vm.runInNewContext(source,{URL,location:{origin:'https://gateway.test',host:'gateway.test'},document,window,MutationObserver});
  const modalObserver=observers.find(observer=>observer.target===document.documentElement);
  assert.ok(modalObserver,'shared script observes the document for modal changes');
  const changed=(records=dialogs.map(target=>({type:'attributes',target})))=>modalObserver.callback(records);
  return {prompts,dialogs,document,windowEvents,documentEvents,changed,get documentQueries(){return documentQueries;}};
}

function dialog(open=true){return {localName:'dialog',open,isConnected:true};}

test('native menu follows any open dialog through long scrolling, nesting, and close',()=>{
  const f=fixture();
  assert.deepEqual(f.prompts.map(call=>call.value),['closed']);
  assert.equal(f.prompts[0].name,'codexbridge-modal:__BRIDGE_CLIPBOARD_TOKEN__');
  const webhook=dialog(),other=dialog();
  f.dialogs.push(webhook);f.changed();
  assert.deepEqual(f.prompts.map(call=>call.value),['closed','open']);
  for(let index=0;index<100;index++)f.changed();
  assert.equal(f.prompts.length,2,'scroll and subtree changes do not reveal the menu');
  f.dialogs.push(other);f.changed();webhook.open=false;f.changed();
  assert.equal(f.prompts.length,2,'menu stays hidden while another modal remains');
  other.open=false;f.changed();
  assert.deepEqual(f.prompts.map(call=>call.value),['closed','open','closed']);
  const late=dialog();f.dialogs.push(late);f.changed();
  assert.equal(f.prompts.at(-1).value,'open','new dialogs are covered without a dialog ID list');
  late.open=false;f.changed();
  assert.equal(f.prompts.at(-1).value,'closed');
});

test('foreground return resends the current modal state to both native shells',()=>{
  const f=fixture(),modal=dialog();f.dialogs.push(modal);f.changed();
  f.windowEvents.focus();
  assert.equal(f.prompts.at(-1).value,'open');
  f.document.hidden=true;f.documentEvents.visibilitychange();
  const before=f.prompts.length;
  f.document.hidden=false;f.documentEvents.visibilitychange();
  assert.equal(f.prompts.length,before+1);
  modal.open=false;f.changed();assert.equal(f.prompts.at(-1).value,'closed');
});
test('an already open modal is reported on initial injection',()=>{
  const f=fixture([dialog()]);assert.deepEqual(f.prompts.map(call=>call.value),['open']);
});

test('streamed message edits skip whole-document modal queries and detached dialogs release the native menu',()=>{
  const f=fixture(),baseline=f.documentQueries;
  const stream=[{type:'childList',addedNodes:[{nodeType:3},{nodeType:1,localName:'span',firstElementChild:null}]}];
  for(let i=0;i<100;i++)f.changed(stream);
  assert.equal(f.documentQueries,baseline);
  const modal=dialog();f.dialogs.push(modal);
  const container={nodeType:1,localName:'section',firstElementChild:modal,querySelector:()=>modal};
  f.changed([{type:'childList',addedNodes:[container]}]);
  assert.equal(f.prompts.at(-1).value,'open');
  const openQueries=f.documentQueries;
  for(let i=0;i<100;i++)f.changed(stream);
  assert.equal(f.documentQueries,openQueries);
  modal.isConnected=false;f.dialogs.pop();
  f.changed([{type:'childList',addedNodes:[],removedNodes:[container]}]);
  assert.equal(f.prompts.at(-1).value,'closed');
});

test('both mobile apps forward only supported theme preferences from the main frame',()=>{
  const f=fixture();
  for(const theme of ['dark','light','system'])f.documentEvents['bridge-theme-change']({detail:{theme,private:'ignored'}});
  const calls=f.prompts.filter(call=>call.name.startsWith('codexbridge-theme:'));
  assert.deepEqual(calls.map(call=>call.value),['dark','light','system']);
  for(const theme of ['',null,'auto','dark\n'])f.documentEvents['bridge-theme-change']({detail:{theme}});
  assert.equal(f.prompts.filter(call=>call.name.startsWith('codexbridge-theme:')).length,3);
  assert.equal(fixture([],true).documentEvents['bridge-theme-change'],undefined);
});

test('both native shells accept only a validated current-page modal signal',()=>{
  const android=fs.readFileSync(path.join(root,'mobile/android/src/io/github/try2love/codexbridge/MainActivity.java'),'utf8');
  const ios=fs.readFileSync(path.join(root,'mobile/ios/BridgePreview/App.swift'),'utf8');
  const a=android.slice(android.indexOf('if(prompt.equals("codexbridge-modal:"'),android.indexOf('if(prompt.equals("codexbridge-session:"'));
  const i=ios.slice(ios.indexOf('if prompt == "codexbridge-modal:"'),ios.indexOf('if prompt == "codexbridge-logout:"'));
  assert.match(a,/view==web&&view\.hasWindowFocus\(\)&&GatewayURL\.sameOrigin\(url,pageOrigin\)&&GatewayURL\.sameOrigin\(view\.getUrl\(\),pageOrigin\)/);
  assert.match(a,/"open"\.equals\(value\)\|\|"closed"\.equals\(value\)/);
  assert.match(a,/menu\.setVisibility\(open\?View\.GONE:View\.VISIBLE\);menu\.setEnabled\(!open\)/);
  assert.match(i,/webView === web, connectionError == nil, UIApplication\.shared\.applicationState == \.active/);
  assert.match(i,/frame\.isMainFrame.*GatewayURL\.same\(source, documentAddress\)/s);
  assert.match(i,/gatewayMenu\.isHidden = state == "open"; gatewayMenu\.isEnabled = state == "closed"/);
  assert.match(ios,/gatewayMenu\.isHidden = home\s+gatewayMenu\.isEnabled = true/);
});
