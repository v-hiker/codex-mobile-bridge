'use strict';
const qrEntries=new Map();
let networkPairing=null;
let transferPicker=null;
let qrPolling=false,qrTick=null,qrPoll=null,pairingCopyTimer;
function pairingLabel(tag,text,cls=''){
  const node=document.createElement(tag);node.textContent=text;if(cls)node.className=cls;return node;
}
function qrIconSvg(){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path=document.createElementNS('http://www.w3.org/2000/svg','path');
  path.setAttribute('d','M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h3v3h3v3h-6zm6 0v1');
  svg.append(path);
  return svg;
}
function updateTransferToggleState(entry){
  if(!transferPicker||transferPicker.activeUrl!==entry?.url)return;
  const open=Boolean(entry.node.open&&entry.running);
  transferPicker.toggle.disabled=!entry.running;
  transferPicker.toggle.setAttribute('aria-expanded',String(open));
  transferPicker.toggleLabel.textContent=entry.running?t(open?'收起二维码':'扫码选择会话'):t('网关未启动');
  transferPicker.stage.hidden=!open;
}
function appendPairing(card,url,running,{dialog=false,transfer=!dialog,mount=true}={}){
  const key=(dialog?(transfer?'transfer-dialog:':'dialog:'):'transfer:')+url;
  let entry=qrEntries.get(key);
  if(!entry){
    const node=document.createElement('div'),image=document.createElement('img');
    node.className=dialog?'qr-frame squircle':'qr-entry';
    image.width=image.height=320;image.hidden=true;
    const status=pairingLabel('p','',dialog?'qr-message':'qr-status');
    const error=pairingLabel('p','',dialog?'qr-message':'error');
    const refresh=pairingLabel('button','',dialog?'btn is-secondary squircle':'primary');
    status.setAttribute('role','status');error.setAttribute('role','alert');refresh.type='button';
    entry={url,dialog,transfer,node,image,status,error,refresh,grant:null,generation:0,busy:false,running};
    if(dialog){
      entry.countdown=pairingLabel('p','','qr-meta tabular');
      node.append(image,status,error);
    }else{
      node.open=false;
      node.dataset.transferUrl=url;
      const body=pairingLabel('div','','qr-body');
      const frame=pairingLabel('div','','qr-frame squircle');
      const hint=pairingLabel('p','','hint'),privacy=pairingLabel('p','','hint');
      frame.hidden=true;
      frame.append(image);
      Object.assign(entry,{frame,hint,privacy});
      body.append(frame,status,error,hint,privacy,refresh);node.append(body);
    }
    refresh.onclick=()=>refreshPairing(entry);
    qrEntries.set(key,entry);
  }
  entry.running=running;
  if(!running&&entry.node.open)entry.node.open=false;
  if(dialog)card.prepend(entry.node,entry.countdown);
  else if(mount&&card)card.append(entry.node);
  renderPairingEntry(entry);
  return entry;
}
function renderTransferEntries(value){
  const container=$('local-transfer-entries');
  if(!container)return;
  const {runtime}=value;
  const urls=value.urls.filter(url=>!isLoopbackAddress(url));
  const options=urls.map(url=>{
    const host=new URL(url).host;
    const label=typeof connectionEntrances==='function'?connectionEntrances([url],value.preferences?.connections)[0]?.label:'';
    return {url,text:label?`${t(label)} · ${host}`:host};
  });
  const signature=JSON.stringify([value.dataDir,runtime.instanceId,runtime.running,options,BridgeI18n.language()]);
  if(container.dataset.addresses===signature&&urls.every(url=>qrEntries.has('transfer:'+url)))return;
  container.dataset.addresses=signature;
  const hadPreviousOpen=Boolean(transferPicker?.open&&runtime.running);
  const previousUrl=transferPicker?.activeUrl;
  if(!urls.length){
    transferPicker=null;
    container.replaceChildren(pairingLabel('p',t('开启局域网或外网访问后，可扫码传输。'),'hint local-transfer-empty'));
    return;
  }
  const activeUrl=urls.includes(previousUrl)?previousUrl:(urls.find(url=>url.startsWith('http://'))||urls[0]);
  const activeStillHadEntry=qrEntries.has('transfer:'+activeUrl);
  const pickerWrap=pairingLabel('div','','local-transfer-picker');
  const label=pairingLabel('label',t('传输入口'),'local-transfer-label');
  label.htmlFor='local-transfer-select';
  const controls=pairingLabel('div','','local-transfer-controls');
  const select=document.createElement('select');
  select.id='local-transfer-select';
  select.className='local-transfer-select';
  for(const item of options){
    const opt=document.createElement('option');
    opt.value=item.url;
    opt.textContent=item.text;
    select.append(opt);
  }
  const toggle=pairingLabel('button','','qr-pill-btn local-transfer-toggle');
  toggle.type='button';
  const toggleLabel=pairingLabel('span','');
  toggle.append(qrIconSvg(),toggleLabel);
  controls.append(select,toggle);
  pickerWrap.append(label,controls);
  const stage=pairingLabel('div','','local-transfer-stage');
  stage.hidden=true;
  container.replaceChildren(pickerWrap,stage);

  transferPicker={select,toggle,toggleLabel,stage,activeUrl,open:false};
  const outerDetails=$('local-data-transfer');
  if(outerDetails&&!outerDetails.dataset.transferToggleBound){
    outerDetails.dataset.transferToggleBound='true';
    outerDetails.addEventListener('toggle',()=>{
      if(!outerDetails.open&&transferPicker?.activeUrl){
        const cur=qrEntries.get('transfer:'+transferPicker.activeUrl);
        if(cur&&cur.node.open){
          cur.node.open=false;
          transferPicker.open=false;
          clearPairing(cur);
          renderPairingEntry(cur);
        }
      }
    });
  }

  for(const url of urls)appendPairing(stage,url,runtime.running,{mount:false});
  select.value=activeUrl;
  const activeEntry=qrEntries.get('transfer:'+activeUrl);
  if(activeEntry){
    stage.replaceChildren(activeEntry.node);
    const shouldStayOpen=hadPreviousOpen&&activeStillHadEntry&&Boolean(activeEntry.node.open);
    activeEntry.node.open=shouldStayOpen;
    transferPicker.open=shouldStayOpen;
    renderPairingEntry(activeEntry);
  }

  select.onchange=()=>{
    if(!transferPicker)return;
    const prev=qrEntries.get('transfer:'+transferPicker.activeUrl);
    const wasOpen=Boolean(prev?.node.open&&prev.running);
    if(prev&&prev.node.open){
      prev.node.open=false;
      clearPairing(prev);
      renderPairingEntry(prev);
    }
    transferPicker.activeUrl=select.value;
    const next=qrEntries.get('transfer:'+transferPicker.activeUrl);
    if(!next)return;
    stage.replaceChildren(next.node);
    if(wasOpen&&next.running){
      next.node.open=true;
      transferPicker.open=true;
      refreshPairing(next);
    }else{
      next.node.open=false;
      transferPicker.open=false;
      renderPairingEntry(next);
    }
  };

  toggle.onclick=()=>{
    if(!transferPicker)return;
    const entry=qrEntries.get('transfer:'+transferPicker.activeUrl);
    if(!entry||!entry.running)return;
    if(entry.node.open){
      entry.node.open=false;
      transferPicker.open=false;
      clearPairing(entry);
      renderPairingEntry(entry);
    }else{
      entry.node.open=true;
      transferPicker.open=true;
      refreshPairing(entry);
    }
  };
}
function bindNetworkPairing(){
  $('pairing-download').onclick=()=>api.open('releases').catch(showError);
  $('pairing-copy').onclick=async()=>{
    const entry=networkPairing;
    if(!entry)return;
    try{
      await api.copy(entry.url);
      if(networkPairing!==entry)return;
      const button=$('pairing-copy');
      button.textContent='✓ '+t('已复制');
      clearTimeout(pairingCopyTimer);
      pairingCopyTimer=setTimeout(()=>button.textContent=t('复制地址'),1500);
    }catch(error){showError(error);}
  };
}
function openNetworkPairing(url,{transfer=false}={}){
  const dialog=$('network-pairing');
  if(dialog.open||!snapshot?.runtime.running||!snapshot.urls.includes(url))return;
  if(transfer&&(!snapshot.preferences.lan||!isLanAddress(url,snapshot)))return;
  closeNetworkPairing();
  $('network-pairing-address').textContent=url;
  const entry=appendPairing($('network-pairing-content'),url,true,{dialog:true,transfer});
  entry.overview=activeTab==='overview';
  entry.label=transfer?'局域网直传':connectionEntrances([url],snapshot.preferences.connections)[0].label;
  networkPairing=entry;
  $('pairing-download').before(entry.refresh);
  dialog.onclose=()=>{if(!dialog.open&&networkPairing===entry)closeNetworkPairing();};
  dialog.showModal();
  entry.node.open=true;
  return refreshPairing(entry);
}
function closeNetworkPairing(){
  if(!networkPairing)return;
  const entry=networkPairing;
  networkPairing=null;
  entry.node.open=false;
  clearPairing(entry);
  entry.refresh.remove();
  entry.node.remove();
  entry.countdown.remove();
  clearTimeout(pairingCopyTimer);
  $('pairing-copy').textContent=t('复制地址');
  const dialog=$('network-pairing');
  if(dialog.open)dialog.close();
}

function pairingSessionHint(hours){
  if(!Number.isInteger(hours)||hours<0)return '';
  return hours===0?t('手机 App 登录后长期有效。'):t('手机 App 登录后 {duration}内有效。').replace('{duration}',BridgeI18n.loginDuration(hours));
}
function renderPairingEntry(entry){
  const {grant}=entry;
  const remaining=grant?Math.max(0,Math.ceil(grant.expires-Date.now()/1000)):0;
  const state=grant?.state==='active'&&!remaining?'expired':grant?.state;
  const active=entry.node.open&&state==='active';
  entry.image.alt=t(entry.transfer?'扫码选择会话':'扫码登录');entry.image.hidden=!active;
  if(active&&entry.image.src!==grant.image)entry.image.src=grant.image;
  if(!active)entry.image.removeAttribute('src');
  const message=entry.busy?'正在检查连接并生成二维码…':state==='used'?'手机已登录，此二维码已失效。':state==='expired'?'二维码已过期，请刷新。':'';
  const time=Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0');
  const countdown=active?t('二维码剩余时间 {time}').replace('{time}',time):'';
  const session=active?pairingSessionHint(grant.mobileHours):'';
  const hint=t(entry.transfer?'使用新版手机 App 扫码，选择要保存到手机的会话，核对下载量后开始传输。':isLanAddress(entry.url,snapshot)?'使用 Bridge App 扫码，安全直连这台电脑。':'使用 Bridge App 或手机相机扫码登录。');
  entry.error.textContent=t(entry.errorMessage||'');entry.error.hidden=!entry.errorMessage;
  entry.refresh.textContent=t('刷新二维码');entry.refresh.disabled=entry.busy||!entry.running;
  if(entry.dialog){
    entry.status.textContent=t(message);
    entry.countdown.hidden=!active;
    entry.countdown.textContent=countdown;
    if(networkPairing===entry){
      $('network-pairing-title').textContent=t(entry.transfer?'本地数据传输':'扫码连接');
      $('network-pairing-kind').textContent=t(entry.label);
      $('network-pairing-note').textContent=[hint,session].filter(Boolean).join(' ');
      const refresh=!entry.overview||!!entry.errorMessage||state==='expired'||state==='used';
      entry.refresh.hidden=!refresh;
      $('pairing-download').hidden=refresh;
    }
    return;
  }
  if(entry.frame)entry.frame.hidden=!active;
  if(entry.summary)entry.summary.textContent=t('扫码选择会话')+' '+new URL(entry.url).host+(entry.running?'':' ('+t('网关未启动')+')');
  entry.status.textContent=message?t(message):countdown;
  entry.hint.textContent=hint;
  const privacy=t('二维码 5 分钟内有效，仅可使用一次。持有码即可登录，请勿分享截图。收起或刷新会撤销旧码。');
  entry.privacy.textContent=[privacy,session].filter(Boolean).join(' ');
  updateTransferToggleState(entry);
}
function renderPairing(){for(const entry of qrEntries.values())renderPairingEntry(entry);}
function refreshPairing(entry){
  for(const other of qrEntries.values())if(other!==entry&&other.url===entry.url&&other.node.open){clearPairing(other);other.node.open=false;}
  const generation=++entry.generation;
  const preceding=entry.grant;entry.busy=true;entry.grant=null;entry.errorMessage='';renderPairingEntry(entry);
  // Rapid collapse/reopen must not let an older probe revoke a newer code.
  const previous=Promise.all([...qrEntries.values()].filter(other=>other.url===entry.url&&other.task).map(other=>other.task));
  entry.task=(async()=>{
    await previous;
    if(generation!==entry.generation)return;
    try{
      if(preceding)await api.pairing({action:'revoke',id:preceding.id});
      const grant=await api.pairing({action:'create',url:entry.url,...(entry.transfer?{purpose:'history-transfer'}:{})});
      if(generation!==entry.generation){await api.pairing({action:'revoke',id:grant.id});return;}
      entry.grant=grant;
    }catch(error){if(generation===entry.generation)entry.errorMessage=error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');}
    finally{if(generation===entry.generation){entry.busy=false;renderPairingEntry(entry);syncPairingClocks();}}
  })();
  return entry.task;
}
function clearPairing(entry){
  const grant=entry.grant;entry.generation++;entry.grant=null;entry.busy=false;
  entry.image.removeAttribute('src');entry.image.hidden=true;
  if(entry.frame)entry.frame.hidden=true;
  if(grant)api.pairing({action:'revoke',id:grant.id}).catch(()=>{});
  syncPairingClocks();
}
function resetPairing(){closeNetworkPairing();for(const entry of qrEntries.values()){clearPairing(entry);entry.node.open=false;}qrEntries.clear();}
function prunePairing(urls){
  const available=new Set(urls);
  if(networkPairing&&!available.has(networkPairing.url))closeNetworkPairing();
  for(const [key,entry] of qrEntries)if(!available.has(entry.url)){qrEntries.delete(key);clearPairing(entry);entry.node.open=false;}
}
function openPairings(){
  return document.hidden?[]:[...qrEntries.values()].filter(e=>e.node.open&&e.grant?.state==='active');
}
function syncPairingClocks(){
  if(openPairings().some(e=>e.grant.expires>Date.now()/1000)){
    if(qrTick===null)qrTick=setInterval(tickPairing,1000);
    if(qrPoll===null)qrPoll=setInterval(pollPairing,3000);
  }else{
    if(qrTick!==null)clearInterval(qrTick);
    if(qrPoll!==null)clearInterval(qrPoll);
    qrTick=qrPoll=null;
  }
}
function tickPairing(){
  for(const entry of openPairings())renderPairingEntry(entry);
  syncPairingClocks();
}
function pollPairing(){
  const entries=openPairings().filter(e=>e.grant.expires>Date.now()/1000);
  if(qrPolling||!entries.length)return;
  const grants=entries.map(e=>e.grant);qrPolling=true;
  api.pairing({action:'status',ids:grants.map(g=>g.id)}).then(value=>{
    entries.forEach((entry,i)=>{if(entry.grant===grants[i])entry.grant.state=value.states[grants[i].id]||'expired';});
  }).catch(()=>entries.forEach((entry,i)=>{if(entry.grant===grants[i])entry.grant.state='expired';})).finally(()=>{
    qrPolling=false;
    for(const entry of entries)if(entry.node.open&&!document.hidden)renderPairingEntry(entry);
    syncPairingClocks();
  });
}
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden){for(const entry of qrEntries.values())if(entry.node.open)renderPairingEntry(entry);}
  syncPairingClocks();
});
