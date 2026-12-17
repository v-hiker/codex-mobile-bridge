'use strict';
// Appearance is cached locally; authenticated gateways can share display settings
// across entry URLs without changing native client or account settings.
const ChatLayoutPreferences=typeof ChatPreferences==='undefined'?require('./chat-preferences.js'):ChatPreferences;
const ChatAppearance=(()=>{
  const defaults={theme:'system',accent:'#14161a',fontSize:16,codeSize:13,density:'standard',listFontSize:null,listDensity:'standard',listSessionGap:null,listHeaderGap:0,showReasoning:true,showProcess:true,showToolImages:true,showSystemActivity:false,showActivity:true,showComputer:true,showPushplus:true,showAccounts:true,showFileThumbnails:true,chatLayouts:ChatLayoutPreferences.layouts()};
  function normalize(value={}){
    if(!value||typeof value!=='object')value={};
    return {chatLayouts:ChatLayoutPreferences.layouts(value.chatLayouts),theme:['system','light','dark'].includes(value.theme)?value.theme:defaults.theme,
      accent:/^#[0-9a-f]{6}$/i.test(value.accent)?value.accent:defaults.accent,
      fontSize:Number.isInteger(value.fontSize)&&value.fontSize>=10&&value.fontSize<=32?value.fontSize:defaults.fontSize,
      codeSize:Number.isInteger(value.codeSize)&&value.codeSize>=8&&value.codeSize<=28?value.codeSize:defaults.codeSize,
      density:['compact','standard','relaxed'].includes(value.density)?value.density:defaults.density,
      listFontSize:Number.isInteger(value.listFontSize)&&value.listFontSize>=10&&value.listFontSize<=28?value.listFontSize:defaults.listFontSize,
      listDensity:['compact','standard','relaxed'].includes(value.listDensity)?value.listDensity:['compact','standard','relaxed'].includes(value.density)?value.density:defaults.listDensity,
      listSessionGap:Number.isInteger(value.listSessionGap)&&value.listSessionGap>=0&&value.listSessionGap<=40?value.listSessionGap:defaults.listSessionGap,
      listHeaderGap:Number.isInteger(value.listHeaderGap)&&value.listHeaderGap>=0&&value.listHeaderGap<=40?value.listHeaderGap:defaults.listHeaderGap,
      showReasoning:typeof value.showReasoning==='boolean'?value.showReasoning:defaults.showReasoning,
      showProcess:typeof value.showProcess==='boolean'?value.showProcess:defaults.showProcess,
      showToolImages:typeof value.showToolImages==='boolean'?value.showToolImages:defaults.showToolImages,
      showSystemActivity:typeof value.showSystemActivity==='boolean'?value.showSystemActivity:defaults.showSystemActivity,
      showPushplus:typeof value.showPushplus==='boolean'?value.showPushplus:defaults.showPushplus,
      showAccounts:typeof value.showAccounts==='boolean'?value.showAccounts:defaults.showAccounts,
      showFileThumbnails:typeof value.showFileThumbnails==='boolean'?value.showFileThumbnails:defaults.showFileThumbnails,
      showComputer:typeof value.showComputer==='boolean'?value.showComputer:defaults.showComputer,
      showActivity:typeof value.showActivity==='boolean'?value.showActivity:defaults.showActivity};
  }
  function luminance(hex){
    const rgb=hex.match(/[0-9a-f]{2}/gi).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;
  }
  function contrast(a,b){const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);}
  function colors(accent,dark){
    const lower=String(accent||'').toLowerCase();
    if(lower==='#14161a'||lower==='#111318'){
      return dark
        ?{accent:'#f2f4f8',text:'#93c5fd',ink:'#0e1014',actionBg:'#f2f4f8',actionInk:'#0e1014',soft:'rgba(242,244,248,0.11)'}
        :{accent:'#14161a',text:'#1d4ed8',ink:'#ffffff',actionBg:'#14161a',actionInk:'#ffffff',soft:'rgba(20,22,26,0.08)'};
    }
    const background=dark?'#0e1014':'#ffffff',elevated=dark?'#171a21':'#ffffff';
    let text=accent;
    const rgb=accent.match(/[0-9a-f]{2}/gi).map(v=>parseInt(v,16));
    for(let step=1;(contrast(text,background)<4.5||contrast(text,elevated)<4.5)&&step<=24;step++){
      text='#'+rgb.map(v=>Math.round(v+((dark?255:0)-v)*step/24).toString(16).padStart(2,'0')).join('');
    }
    const ink=contrast(accent,'#ffffff')>=contrast(accent,'#000000')?'#ffffff':'#000000';
    return {accent,text,ink,actionBg:accent,actionInk:ink,soft:accent+(dark?'24':'14')};
  }
  return {defaults,normalize,colors};
})();
if(typeof module!=='undefined')module.exports=ChatAppearance;

if(typeof document!=='undefined')(()=>{
  const get=id=>document.getElementById(id),root=document.documentElement;
  const key='bridge-appearance',system=window.matchMedia('(prefers-color-scheme: dark)');
  let saved;try{saved=JSON.parse(localStorage.getItem(key));}catch{}
  let settings=ChatAppearance.normalize(saved),previewSettings=null;
  const composer=get('composer');
  function preserveReading(change){
    const timeline=typeof chatTimeline==='undefined'?null:chatTimeline;
    const anchor=timeline?.capture(),bottom=timeline?.following;
    const lists=[...document.querySelectorAll('.sessions')].filter(list=>list.clientHeight>0).map(list=>{
      const top=list.getBoundingClientRect().top,scroll=list.scrollTop;
      const rows=scroll>0?[...list.querySelectorAll('.session')].filter(node=>node.getBoundingClientRect().height>0):[],index=rows.findIndex(node=>node.getBoundingClientRect().bottom>top),row=rows[index];
      return {list,scroll,row,previous:rows[index-1],offset:row?row.getBoundingClientRect().top-top:0};
    });
    change();
    requestAnimationFrame(()=>{
      if(timeline&&timeline===chatTimeline)timeline.restore(anchor,bottom);
      for(const {list,scroll,row,previous,offset} of lists){
        if(!list.isConnected||!list.clientHeight)continue;
        if(row?.isConnected&&list.contains(row)){
          const bounds=row.getBoundingClientRect(),gap=previous?.isConnected?bounds.top-previous.getBoundingClientRect().bottom:Infinity;
          const visibleOffset=Math.min(Math.max(offset,1-bounds.height),gap);
          list.scrollTop+=bounds.top-list.getBoundingClientRect().top-visibleOffset;
        }
        else list.scrollTop=scroll;
      }
    });
  }
  const COMPUTER_OVERRIDE_KEY='bridge-show-computer-override';
  function computerDefaultHidden(){
    let overridden=null;
    try{overridden=localStorage.getItem(COMPUTER_OVERRIDE_KEY);}catch{}
    if(overridden!==null)return false;
    const native=typeof BridgeHost!=='undefined'&&typeof BridgeHost.hasNativeLayout==='function'?BridgeHost.hasNativeLayout():false;
    return !native&&!window.BridgeCloudWeb;
  }
  function save(notify=true){try{localStorage.setItem(key,JSON.stringify(settings));}catch{}if(notify)document.dispatchEvent(new CustomEvent('bridge-appearance-change',{detail:{...settings}}));}
  function apply(values=previewSettings||settings){
    const settings=values;
    const dark=settings.theme==='dark'||settings.theme==='system'&&(window.BridgeNativeTheme?.dark??system.matches);
    const themeChanged=root.dataset.theme&&root.dataset.theme!==(dark?'dark':'light');
    if(themeChanged)root.classList.add('theme-switching');
    const colors=ChatAppearance.colors(settings.accent,dark);
    const effectiveComputer=computerDefaultHidden()?false:settings.showComputer;
    root.dataset.theme=dark?'dark':'light';root.dataset.density=settings.density;root.dataset.listDensity=settings.listDensity;
    root.dataset.showActivity=String(settings.showActivity);
    root.dataset.showComputer=String(effectiveComputer);get('appearance-computer').checked=effectiveComputer;
    root.dataset.showPushplus=String(settings.showPushplus);root.dataset.showAccounts=String(settings.showAccounts);
    root.dataset.showFileThumbnails=String(settings.showFileThumbnails);
    get('appearance-file-thumbnails').checked=settings.showFileThumbnails;
    window.BridgeWorkbench?.setThumbnails(settings.showFileThumbnails);
    get('appearance-pushplus').checked=settings.showPushplus;get('appearance-accounts').checked=settings.showAccounts;
    root.dataset.showReasoning=String(settings.showReasoning);root.dataset.showProcess=String(settings.showProcess);
    root.dataset.showToolImages=String(settings.showToolImages);
    get('appearance-tool-images').checked=settings.showToolImages;
    root.dataset.showSystemActivity=String(settings.showSystemActivity);
    const sysActivity=get('appearance-system-activity');if(sysActivity)sysActivity.checked=settings.showSystemActivity;
    if(typeof chatTimeline!=='undefined')chatTimeline?.setVisibility(settings);
    root.style.setProperty('--accent',colors.accent);
    root.style.setProperty('--accent-ink',colors.ink);
    root.style.setProperty('--green',colors.text);
    root.style.setProperty('--action-bg',colors.actionBg);
    root.style.setProperty('--action-ink',colors.actionInk);
    root.style.setProperty('--soft',colors.soft);
    root.style.setProperty('--message-size',settings.fontSize+'px');
    root.style.setProperty('--code-size',settings.codeSize+'px');
    for(const [name,value] of [['--session-font-size',settings.listFontSize],['--session-meta-size',settings.listFontSize===null?null:Math.max(11,settings.listFontSize-3)],['--session-source-size',settings.listFontSize===null?null:Math.max(11,settings.listFontSize-4)],['--session-gap',settings.listSessionGap]]){
      if(value===null)root.style.removeProperty(name);else root.style.setProperty(name,value+'px');
    }
    root.style.setProperty('--session-header-gap',settings.listHeaderGap+'px');
    document.querySelector('meta[name="theme-color"]').content=dark?'#0e1014':'#ffffff';
    for(const [id,value] of Object.entries({theme:settings.theme,accent:settings.accent,font:settings.fontSize,code:settings.codeSize,density:settings.density}))get('appearance-'+id).value=value;
    get('appearance-font-value').textContent=settings.fontSize+' px';get('appearance-code-value').textContent=settings.codeSize+' px';
    listControls();
    window.BridgeChatCustomization?.apply(settings);
    get('appearance-activity').checked=settings.showActivity;get('appearance-reasoning').checked=settings.showReasoning;get('appearance-process').checked=settings.showProcess;
    document.querySelectorAll('[data-accent]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.accent===settings.accent.toLowerCase())));
    if(themeChanged){void root.offsetWidth;requestAnimationFrame(()=>root.classList.remove('theme-switching'));}
  }
  function listControls(){
    const font=settings.listFontSize??(BridgeLayout.isCompactViewport()?14:13),gap=settings.listSessionGap??{compact:0,standard:2,relaxed:4}[settings.listDensity];
    for(const [id,value] of [['list-font',font],['list-session-gap',gap],['list-header-gap',settings.listHeaderGap]]){
      get('appearance-'+id).value=value;get('appearance-'+id+'-value').textContent=value+' px';
    }
    get('appearance-list-density').value=settings.listDensity;
  }
  window.BridgeAppearance={get:()=>structuredClone(settings),preview:values=>preserveReading(()=>{previewSettings=ChatAppearance.normalize(values);apply();}),cancelPreview:()=>preserveReading(()=>{previewSettings=null;apply();}),commit:values=>preserveReading(()=>{previewSettings=null;settings=ChatAppearance.normalize(values);apply();save();})};
  function change(values){preserveReading(()=>{settings=ChatAppearance.normalize({...settings,...values});apply();save();if(Object.hasOwn(values,'theme'))document.dispatchEvent(new CustomEvent('bridge-theme-change',{detail:{theme:settings.theme}}));});}
  function nativeTheme(){
    const value=window.BridgeNativeTheme;
    if(!value||!['system','light','dark'].includes(value.theme)||typeof value.dark!=='boolean')return;
    preserveReading(()=>{settings=ChatAppearance.normalize({...settings,theme:value.theme});apply();save(false);});
  }
  document.addEventListener('bridge-native-theme',nativeTheme);
  document.addEventListener('bridge-appearance-restored',event=>{preserveReading(()=>{settings=ChatAppearance.normalize(event.detail);apply();});});
  const resizeMessage=()=>composerToolbar.resizeInput();
  const chatStyle=get('chat').style;
  const composerSize=new ResizeObserver(([entry])=>{
    const height=Math.ceil(entry.borderBoxSize?.[0]?.blockSize??composer.getBoundingClientRect().height);
    const value=height+'px';
    if(chatStyle.getPropertyValue('--composer-height')!==value)chatStyle.setProperty('--composer-height',value);
  });
  composerSize.observe(composer,{box:'border-box'});
  const pageState=new MutationObserver(()=>document.body.classList.toggle('chat-detail',!get('app').hidden&&get('app').classList.contains('chat-open')));
  pageState.observe(get('app'),{attributes:true,attributeFilter:['hidden','class']});
  if(typeof MutationObserver==='undefined'){}else{
    new MutationObserver(()=>{
      const next=String(computerDefaultHidden()?false:settings.showComputer);
      if(root.dataset.showComputer!==next)apply();
    }).observe(root,{attributes:true,attributeFilter:['class']});
  }
  document.querySelectorAll('[data-open-appearance]').forEach(button=>button.onclick=()=>{
    if(button.closest('#app')&&window.BridgeOpenMoreMenu)return window.BridgeOpenMoreMenu(button);
    if(window.BridgeSettingsDialog)return window.BridgeSettingsDialog.open();
    get('appearance-dialog').showModal();window.loadNotificationDefaults?.();
  });
  get('chat-details-button').onclick=()=>window.openCodexSessionMenu(get('chat-details-button'));
  // This script is loaded after app.js, which binds the existing close controls.
  get('appearance-language').onchange=()=>{get('phone-language').value=get('appearance-language').value;get('phone-language').onchange();get('appearance-language').value=BridgeI18n.language();};
  get('appearance-theme').onchange=()=>change({theme:get('appearance-theme').value});
  get('appearance-accent').oninput=()=>change({accent:get('appearance-accent').value});
  get('appearance-font').oninput=()=>change({fontSize:Number(get('appearance-font').value)});
  get('appearance-code').oninput=()=>change({codeSize:Number(get('appearance-code').value)});
  get('appearance-density').onchange=()=>change({density:get('appearance-density').value});
  get('appearance-list-density').onchange=()=>change({listDensity:get('appearance-list-density').value});
  for(const [id,key] of [['list-font','listFontSize'],['list-session-gap','listSessionGap'],['list-header-gap','listHeaderGap']])get('appearance-'+id).oninput=()=>change({[key]:Number(get('appearance-'+id).value)});
  get('appearance-reasoning').onchange=()=>change({showReasoning:get('appearance-reasoning').checked});
  get('appearance-computer').onchange=()=>{try{localStorage.setItem(COMPUTER_OVERRIDE_KEY,String(get('appearance-computer').checked));}catch{}change({showComputer:get('appearance-computer').checked});};
  get('appearance-activity').onchange=()=>change({showActivity:get('appearance-activity').checked});
  get('appearance-file-thumbnails').onchange=()=>change({showFileThumbnails:get('appearance-file-thumbnails').checked});
  get('appearance-process').onchange=()=>change({showProcess:get('appearance-process').checked});
  get('appearance-tool-images').onchange=()=>change({showToolImages:get('appearance-tool-images').checked});
  const sysActivityInput=get('appearance-system-activity');if(sysActivityInput)sysActivityInput.onchange=()=>change({showSystemActivity:sysActivityInput.checked});
  document.querySelectorAll('[data-accent]').forEach(button=>button.onclick=()=>change({accent:button.dataset.accent}));
  get('appearance-pushplus').onchange=()=>change({showPushplus:get('appearance-pushplus').checked});
  get('appearance-accounts').onchange=()=>change({showAccounts:get('appearance-accounts').checked});
  get('appearance-reset').onclick=()=>{try{localStorage.removeItem(COMPUTER_OVERRIDE_KEY);}catch{}change(ChatAppearance.defaults);};
  system.addEventListener('change',()=>{if(settings.theme==='system')preserveReading(apply);});
  window.addEventListener('resize',listControls);
  const revealMessage=()=>composerToolbar.setCollapsed(false);
  window.BridgePresentation={resizeMessage,openChat:()=>requestAnimationFrame(revealMessage),showError:revealMessage};
  apply();nativeTheme();resizeMessage();
  document.body.classList.toggle('chat-detail',!get('app').hidden&&get('app').classList.contains('chat-open'));
  const chat=get('chat'),timeline=get('timeline'),newer=get('newer'),search=get('search'),app=get('app');
  const reduceMotion=()=>typeof window.matchMedia==='function'&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const jumpLabel=()=>typeof BridgeI18n!=='undefined'&&BridgeI18n.language?.()==='en'?'Jump to bottom':'回到底部';
  let jumpButton=null;
  const syncJumpBottom=()=>{
    if(!jumpButton||!chat||!timeline)return;
    const distance=timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight;
    const newerVisible=Boolean(newer&&!newer.hidden);
    jumpButton.hidden=chat.hidden||newerVisible||distance<=360;
  };
  if(chat&&timeline&&composer){
    jumpButton=document.createElement('button');
    jumpButton.id='jump-bottom';jumpButton.className='jump-bottom';jumpButton.type='button';jumpButton.hidden=true;
    const updateJumpLabel=()=>{const label=jumpLabel();jumpButton.setAttribute('aria-label',label);jumpButton.title=label;};
    updateJumpLabel();
    const svg=(typeof ComposerIcons!=='undefined'&&ComposerIcons.createLucide('arrow-down',{strokeWidth:'2'}))||(()=>{
      const s=document.createElementNS('http://www.w3.org/2000/svg','svg');
      s.setAttribute('viewBox','0 0 24 24');s.setAttribute('fill','none');s.setAttribute('stroke','currentColor');
      s.setAttribute('stroke-width','2');s.setAttribute('stroke-linecap','round');s.setAttribute('stroke-linejoin','round');s.setAttribute('aria-hidden','true');
      const p=document.createElementNS('http://www.w3.org/2000/svg','path');p.setAttribute('d','M12 5v14m7-7-7 7-7-7');
      s.append(p);return s;
    })();
    jumpButton.append(svg);
    composer.before(jumpButton);
    let jumpLongPress=0,jumpHandledLongPress=false,jumpStart=null;
    jumpButton.addEventListener('pointerdown',event=>{
      jumpHandledLongPress=false;
      if(event.button&&event.button!==0)return;
      jumpStart={x:event.clientX,y:event.clientY};
      clearTimeout(jumpLongPress);
      jumpLongPress=setTimeout(()=>{
        jumpLongPress=0;
        if(typeof window.BridgeMobileExperience?.openTurnNavigator==='function'){
          jumpHandledLongPress=true;
          window.BridgeHaptics?.trigger?.('medium');
          window.BridgeMobileExperience.openTurnNavigator();
        }
      },420);
    });
    const cancelJumpPress=()=>{clearTimeout(jumpLongPress);jumpLongPress=0;jumpStart=null;};
    jumpButton.addEventListener('pointermove',event=>{
      if(!jumpStart)return;
      if(Math.hypot(event.clientX-jumpStart.x,event.clientY-jumpStart.y)>10)cancelJumpPress();
    },{passive:true});
    jumpButton.addEventListener('pointerup',cancelJumpPress);
    jumpButton.addEventListener('pointercancel',cancelJumpPress);
    jumpButton.onclick=()=>{
      if(jumpHandledLongPress){jumpHandledLongPress=false;return;}
      window.BridgeHaptics?.trigger?.('light');
      if(typeof timeline.scrollTo==='function')timeline.scrollTo({top:timeline.scrollHeight,behavior:reduceMotion()?'auto':'smooth'});
      else timeline.scrollTop=timeline.scrollHeight;
    };
    timeline.addEventListener('scroll',syncJumpBottom,{passive:true});
    if(typeof ResizeObserver!=='undefined')new ResizeObserver(syncJumpBottom).observe(timeline);
    if(typeof MutationObserver!=='undefined'){
      new MutationObserver(syncJumpBottom).observe(chat,{attributes:true,attributeFilter:['hidden']});
      if(newer)new MutationObserver(syncJumpBottom).observe(newer,{attributes:true,attributeFilter:['hidden']});
    }
    document.addEventListener('bridge-language',updateJumpLabel);
    syncJumpBottom();
  }
  if(search){
    try{search.type='search';}catch{}
    search.addEventListener('keydown',event=>{
      if(event.key!=='Escape')return;
      if(search.value){search.value='';search.dispatchEvent(new Event('input',{bubbles:true}));event.preventDefault();}
      else search.blur();
    });
  }
  const enhanceWelcome=(welcomeEl,isDesktop=false)=>{
    if(!welcomeEl||welcomeEl.querySelector('.welcome-actions')||typeof welcomeEl.append!=='function'||typeof document.createElement!=='function'||typeof document.createElementNS!=='function')return;
    const actions=document.createElement('div');actions.className='welcome-actions';
    const isApple=typeof navigator!=='undefined'&&/Mac|iPhone|iPad|iPod/i.test(navigator.platform||'');
    const createBtn=document.createElement('button');if(!isDesktop)createBtn.id='welcome-new-chat';createBtn.className='welcome-primary';createBtn.type='button';
    const plusIcon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    plusIcon.setAttribute('viewBox','0 0 24 24');plusIcon.setAttribute('fill','none');plusIcon.setAttribute('stroke','currentColor');
    plusIcon.setAttribute('stroke-width','2.2');plusIcon.setAttribute('stroke-linecap','round');plusIcon.setAttribute('stroke-linejoin','round');plusIcon.setAttribute('aria-hidden','true');
    const plusPath=document.createElementNS('http://www.w3.org/2000/svg','path');plusPath.setAttribute('d','M12 5v14M5 12h14');
    plusIcon.append(plusPath);
    const createText=document.createElement('span');
    createBtn.append(plusIcon,createText);
    createBtn.onclick=()=>get('new-chat')?.click();
    const searchBtn=document.createElement('button');if(!isDesktop)searchBtn.id='welcome-search';searchBtn.className='welcome-secondary';searchBtn.type='button';
    const searchIcon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    searchIcon.setAttribute('viewBox','0 0 24 24');searchIcon.setAttribute('fill','none');searchIcon.setAttribute('stroke','currentColor');
    searchIcon.setAttribute('stroke-width','1.9');searchIcon.setAttribute('stroke-linecap','round');searchIcon.setAttribute('stroke-linejoin','round');searchIcon.setAttribute('aria-hidden','true');
    const searchCircle=document.createElementNS('http://www.w3.org/2000/svg','circle');searchCircle.setAttribute('cx','11');searchCircle.setAttribute('cy','11');searchCircle.setAttribute('r','7');
    const searchPath=document.createElementNS('http://www.w3.org/2000/svg','path');searchPath.setAttribute('d','m20 20-3.5-3.5');
    searchIcon.append(searchCircle,searchPath);
    const searchText=document.createElement('span');
    const kbd=document.createElement('kbd');kbd.className='welcome-kbd';kbd.textContent=isApple?'⌘K':'Ctrl K';
    searchBtn.append(searchIcon,searchText,kbd);
    searchBtn.onclick=()=>{
      const activeSearch=isDesktop?(document.querySelector('.ds-list .search')||search):search;
      if(!activeSearch)return;
      if(app?.classList?.contains('chat-list-collapsed')){
        const toggle=document.querySelector('.chat-list-toggle');
        if(toggle)toggle.click();else app.classList.remove('chat-list-collapsed');
      }
      activeSearch.focus();activeSearch.select();
    };
    const recent=document.createElement('section');recent.className='welcome-recent';recent.hidden=true;
    const recentHead=document.createElement('div');recentHead.className='welcome-recent-head';
    const recentTitle=document.createElement('span');
    recentHead.append(recentTitle);
    const recentGrid=document.createElement('div');recentGrid.className='welcome-recent-grid';
    recent.append(recentHead,recentGrid);
    const hints=document.createElement('div');hints.className='welcome-hints';
    const makeHint=(keyText)=>{
      const wrap=document.createElement('span');wrap.className='welcome-hint';
      const keyEl=document.createElement('kbd');keyEl.textContent=keyText;
      const textEl=document.createElement('span');
      wrap.append(keyEl,textEl);
      return {wrap,textEl};
    };
    const searchHint=makeHint(isApple?'⌘K':'Ctrl K'),escHint=makeHint('Esc');
    hints.append(searchHint.wrap,escHint.wrap);
    const listRoot=isDesktop?document.querySelector('.ds-list .sessions'):get('sessions');
    let recentFrame=0;
    const renderRecent=()=>{
      recentFrame=0;
      if(!listRoot)return;
      const allRows=[...listRoot.querySelectorAll('.session')].filter(row=>{
        const label=row.querySelector('strong')?.textContent?.trim();
        return label&&!row.hidden;
      });
      if(!allRows.length){recent.hidden=true;recentGrid.replaceChildren();return;}
      const groups=[...listRoot.querySelectorAll('.project-group, .ds-session-group')];
      const picked=[],seen=new Set();
      if(groups.length){
        for(const group of groups){
          if(group.dataset?.unassigned==='true')continue;
          const row=[...group.querySelectorAll('.session')].find(item=>item.querySelector('strong')?.textContent?.trim()&&!item.hidden);
          if(row&&!seen.has(row)){seen.add(row);picked.push(row);}
          if(picked.length>=4)break;
        }
      }
      for(const row of allRows){
        if(picked.length>=4)break;
        if(!seen.has(row)){seen.add(row);picked.push(row);}
      }
      recentGrid.replaceChildren(...picked.map(row=>{
        const card=document.createElement('button');card.type='button';card.className='welcome-recent-item';
        const titleRow=document.createElement('span');titleRow.className='welcome-recent-title';
        const indicator=row.querySelector('.session-indicator');
        if(indicator){
          const dot=document.createElement('span');dot.className='welcome-recent-dot';
          for(const cls of ['completed','ended','awaiting','unknown'])if(indicator.classList.contains(cls))dot.classList.add(cls);
          titleRow.append(dot);
        }
        const titleSpan=document.createElement('span');
        titleSpan.textContent=row.querySelector('strong')?.textContent?.trim()||'';
        titleRow.append(titleSpan);
        const groupName=row.closest('.project-group, .ds-session-group')?.querySelector('.project-group-name')?.textContent?.trim();
        const subText=groupName||row.querySelector('small span')?.textContent?.trim()||row.querySelector('.session-source, .ds-session-type')?.textContent?.trim()||'';
        const timeText=row.querySelector('time')?.textContent?.trim()||'';
        card.append(titleRow);
        if(subText||timeText){
          const metaRow=document.createElement('span');metaRow.className='welcome-recent-meta';
          const ctxSpan=document.createElement('span');ctxSpan.textContent=subText;
          metaRow.append(ctxSpan);
          if(timeText){const tEl=document.createElement('time');tEl.textContent=timeText;metaRow.append(tEl);}
          card.append(metaRow);
        }
        card.onclick=()=>{
          const rowId=row.dataset?.id,rowHost=row.dataset?.host;
          const target=(row.isConnected?row:null)||[...listRoot.querySelectorAll('.session')].find(item=>item.dataset?.id===rowId&&(!rowHost||item.dataset?.host===rowHost))||[...listRoot.querySelectorAll('.session')].find(item=>item.dataset?.id===rowId);
          target?.click();
        };
        return card;
      }));
      recent.hidden=picked.length===0;
    };
    const scheduleRecent=()=>{if(!recentFrame)recentFrame=requestAnimationFrame(renderRecent);};
    if(listRoot&&typeof MutationObserver!=='undefined'){
      new MutationObserver(scheduleRecent).observe(listRoot,{childList:true,subtree:true,attributes:true,attributeFilter:['class','hidden']});
      renderRecent();
    }
    const syncWelcomeLabels=()=>{
      const en=typeof BridgeI18n!=='undefined'&&BridgeI18n.language?.()==='en';
      createText.textContent=en?'New chat':'新建聊天';
      searchText.textContent=en?'Search chats':'搜索聊天';
      recentTitle.textContent=en?'Recent conversations':'最近会话';
      searchHint.textEl.textContent=en?'Quick search':'快速搜索';
      escHint.textEl.textContent=en?'Clear filter':'清空筛选';
    };
    syncWelcomeLabels();
    document.addEventListener('bridge-language',syncWelcomeLabels);
    actions.append(createBtn,searchBtn);welcomeEl.append(actions,recent,hints);
  };
  enhanceWelcome(get('welcome'),false);
  enhanceWelcome(document.querySelector('.ds-welcome'),true);
  document.addEventListener('keydown',event=>{
    if(!(event.ctrlKey||event.metaKey)||event.altKey||event.shiftKey||event.key.toLowerCase()!=='k')return;
    if(!search||!app||app.hidden||document.querySelector('dialog[open]'))return;
    if(window.innerWidth<=720&&app.classList.contains('chat-open'))return;
    if(app.classList.contains('chat-list-collapsed')){
      const toggle=document.querySelector('.chat-list-toggle');
      if(toggle)toggle.click();else app.classList.remove('chat-list-collapsed');
    }
    event.preventDefault();search.focus();search.select();
  });
})();
