'use strict';
// UI messages only. Never translate chat content, commands, model IDs or user input.
const BridgeI18n=(()=>{
const en={};
const zh={};
function registerEnglish(dict){
  if(!dict||typeof dict!=='object')return en;
  Object.assign(en,dict);
  for(const [key,value] of Object.entries(dict))if(value!=='')zh[value]=key;
  return en;
}
if(typeof module!=='undefined'&&typeof require==='function'){
  try{registerEnglish(require('./i18n-en.js'));}catch{}
}
if(globalThis.__BRIDGE_I18N_EN__)registerEnglish(globalThis.__BRIDGE_I18N_EN__);
let lang='zh';
try{lang=localStorage.getItem('bridge-language')==='en'?'en':'zh';}catch{}
if(typeof window!=='undefined'&&['en','zh'].includes(window.BridgeNativeLanguage?.value))lang=window.BridgeNativeLanguage.value;
function hasEnglish(){return Object.keys(en).length>0;}
let englishLoading=null;
function ensureEnglish(){
  if(hasEnglish())return Promise.resolve(en);
  if(globalThis.__BRIDGE_I18N_EN__)return Promise.resolve(registerEnglish(globalThis.__BRIDGE_I18N_EN__));
  if(englishLoading)return englishLoading;
  if(globalThis.BridgeFeatures?.load){
    englishLoading=globalThis.BridgeFeatures.load('i18n-en').then(()=>{
      if(globalThis.__BRIDGE_I18N_EN__)registerEnglish(globalThis.__BRIDGE_I18N_EN__);
      if(typeof document!=='undefined'&&typeof CustomEvent!=='undefined')document.dispatchEvent(new CustomEvent('bridge-i18n-loaded'));
      return en;
    }).finally(()=>{englishLoading=null;});
    return englishLoading;
  }
  return Promise.resolve(en);
}
function translateEnglish(source){
  if(typeof source==='string')source=source.replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');
  if(Object.hasOwn(en,source))return en[source];
  const wslFailure=/^WSL 启动失败，系统错误：(Wsl\/[\w/]+)$/.exec(source);
  if(wslFailure)return 'WSL failed to start. System error: '+wslFailure[1];
  const sshIndex=/^读取 SSH 主机“([\s\S]+)”的会话索引(失败|超时)，请检查该主机的 SSH 连接后重试$/.exec(source);
  if(sshIndex)return (sshIndex[2]==='超时'?'Reading the chat index on SSH host “'+sshIndex[1]+'” timed out.':'Cannot read the chat index on SSH host “'+sshIndex[1]+'”.')+' Check this host’s SSH connection and try again.';
  const sshSettings=/^无法读取 SSH 主机“([\s\S]+)”的连接设置，请检查该主机后重试$/.exec(source);
  if(sshSettings)return 'Cannot read the connection settings for SSH host “'+sshSettings[1]+'”. Check this host and try again.';
  const quitError=/^macOS 退出请求失败，请检查客户端状态（quit: native-error; code: (-?\d+)）$/.exec(source);
  if(quitError)return 'The macOS quit request failed. Check the client status (quit: native-error; code: '+quitError[1]+').';
  const fileLimit=/^文件超过 (\d+) MB 下载限制$/.exec(source);
  if(fileLimit)return 'The file exceeds the '+fileLimit[1]+' MiB click-to-download limit.';
  const failed=/^部分通道发送失败：(.+)；请在手机确认其他通道是否收到。$/.exec(source);
  if(failed)return 'Some channels failed: '+failed[1]+'. Check your phone for messages from the other channels.';
  const feishu=/^飞书未接受通知（(\d+)：([^）]+)）$/.exec(source);
  if(feishu)return 'Feishu did not accept the notification ('+feishu[1]+': '+(en[feishu[2]]||en['请检查机器人配置']||'Check bot configuration')+').';
  const dingtalk=/^钉钉未接受通知（(-?\d+)：([^）]+)）$/.exec(source);
  if(dingtalk)return 'DingTalk did not accept the notification ('+dingtalk[1]+': '+(en[dingtalk[2]]||en['请检查机器人配置']||'Check bot configuration')+').';
  const providerError=/^(飞书|钉钉|Discord|Telegram)\s*(响应格式不正确|未接受通知，请检查地址和网络|未接受通知（HTTP (\d+)）)$/.exec(source);
  if(providerError){const name=({飞书:'Feishu',钉钉:'DingTalk'})[providerError[1]]||providerError[1];return providerError[2]==='响应格式不正确'?'Invalid response from '+name+'.':providerError[3]?name+' did not accept the notification (HTTP '+providerError[3]+').':name+' did not accept the notification. Check the endpoint and network.';}
  const agyCommand=/^当前 Antigravity 原生环境暂未提供 \/(\S+) (指令|模式)$/.exec(source);
  if(agyCommand)return 'The current Antigravity native environment does not provide the /'+agyCommand[1]+(agyCommand[2]==='模式'?' mode.':' command.');
  return source;
}
function t(source){return lang==='en'?translateEnglish(source):(zh[source]??source);}
function loginDuration(hours){
  if(hours===0)return t('不自动过期');
  if(hours===1)return t('1 小时');
  if(hours===24)return t('1 天');
  return hours%24===0?t('{n} 天').replace('{n}',hours/24):t('{n} 小时').replace('{n}',hours);
}
function apply(root=document){
  document.documentElement.lang=lang==='en'?'en':'zh-CN';
  root.querySelectorAll('[data-i18n]').forEach(node=>{const value=t(node.dataset.i18n);if(node.children?.length){const text=[...node.childNodes].find(n=>n.nodeType===3);if(text)text.textContent=value;}else node.textContent=value;});
  for(const attr of ['placeholder','aria-label','title'])root.querySelectorAll('[data-i18n-'+attr+']').forEach(node=>node.setAttribute(attr,t(node.getAttribute('data-i18n-'+attr))));
  document.querySelectorAll('[data-language]').forEach(node=>node.value=lang);
}
function setLanguage(value){
  lang=value==='en'?'en':'zh';
  try{localStorage.setItem('bridge-language',lang);}catch{}
  if(lang==='en'&&!hasEnglish()&&globalThis.BridgeFeatures?.load){
    ensureEnglish().then(()=>{
      if(lang!=='en')return;
      if(typeof document!=='undefined'){
        apply();
        if(typeof CustomEvent!=='undefined')document.dispatchEvent(new CustomEvent('bridge-language',{detail:lang}));
      }
    }).catch(()=>{});
  }
  if(typeof document!=='undefined'&&typeof CustomEvent!=='undefined')document.dispatchEvent(new CustomEvent('bridge-language',{detail:lang}));
}
function source(text){return Object.hasOwn(en,text)?text:zh[text];}
return {t,translateEnglish,apply,setLanguage,registerEnglish,ensureEnglish,hasEnglish,source,loginDuration,language:()=>lang,locale:()=>lang==='en'?'en-US':'zh-CN',dictionary:en};
})();
if(typeof globalThis!=='undefined')globalThis.BridgeI18n=BridgeI18n;
if(typeof module!=='undefined')module.exports=BridgeI18n;
