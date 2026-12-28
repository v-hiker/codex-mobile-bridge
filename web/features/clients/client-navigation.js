'use strict';
let activeFilterDropdown=null;
function bindChatListToolbar(toolbar){
  if(!toolbar||toolbar.dataset?.filterBound)return;
  if(toolbar.dataset)toolbar.dataset.filterBound='1';
  const selectDescriptor=typeof HTMLSelectElement!=='undefined'?Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value'):null;
  const hiddenDescriptor=typeof HTMLElement!=='undefined'?Object.getOwnPropertyDescriptor(HTMLElement.prototype,'hidden'):null;
  const setup=select=>{
    select.classList.add('filter-select-native');
    select.style.width='';
    const trigger=document.createElement('button');
    trigger.type='button';
    trigger.tabIndex=-1;
    trigger.className='filter-dropdown-trigger';
    trigger.setAttribute('aria-hidden','true');
    trigger.setAttribute('aria-haspopup','listbox');
    trigger.setAttribute('aria-expanded','false');
    const label=document.createElement('span');
    label.className='filter-dropdown-label';
    const caret=document.createElement('span');
    caret.className='filter-dropdown-caret';
    caret.setAttribute('aria-hidden','true');
    trigger.append(label,caret);
    select.after(trigger);
    let menu=null,cleanup=null,frame=0,highlighted=-1,suppressNextClick=false,openedBySelect=false;
    const setHighlight=index=>{
      if(!menu)return;
      const items=[...menu.querySelectorAll('.filter-dropdown-item:not(:disabled)')];
      if(!items.length){highlighted=-1;return;}
      highlighted=((index%items.length)+items.length)%items.length;
      for(let i=0;i<items.length;i++){
        if(i===highlighted)items[i].dataset.highlighted='true';
        else delete items[i].dataset.highlighted;
      }
      items[highlighted]?.scrollIntoView?.({block:'nearest'});
    };
    const close=(restoreFocus=false)=>{
      if(!menu)return;
      const currentMenu=menu,focusSelect=openedBySelect;menu=null;highlighted=-1;openedBySelect=false;
      trigger.setAttribute('aria-expanded','false');
      cleanup?.();cleanup=null;
      currentMenu.remove();
      if(activeFilterDropdown===close)activeFilterDropdown=null;
      if(restoreFocus)(focusSelect?select:trigger).focus();
    };
    const renderMenu=()=>{
      if(!menu)return;
      menu.replaceChildren();
      const options=[...select.options];
      const currentValue=select.value;
      for(const option of options){
        const item=document.createElement('button');
        item.type='button';
        item.className='filter-dropdown-item';
        item.setAttribute('role','option');
        const selected=option.value===currentValue;
        item.setAttribute('aria-selected',String(selected));
        item.disabled=!!option.disabled;
        const text=document.createElement('span');
        text.className='filter-dropdown-item-label';
        text.textContent=option.textContent||'';
        const check=document.createElement('span');
        check.className='filter-dropdown-check';
        check.setAttribute('aria-hidden','true');
        item.append(text,check);
        item.onmousedown=event=>{event.preventDefault();};
        item.onclick=event=>{
          event.preventDefault();event.stopPropagation();
          if(option.disabled)return;
          const changed=select.value!==option.value;
          select.value=option.value;
          close(true);
          sync();
          if(changed)select.dispatchEvent(new Event('change',{bubbles:true}));
        };
        menu.append(item);
      }
    };
    const position=()=>{
      if(!menu)return;
      const rect=trigger.getBoundingClientRect();
      menu.style.minWidth=Math.max(136,Math.round(rect.width))+'px';
      const menuRect=menu.getBoundingClientRect();
      const vw=typeof innerWidth==='number'?innerWidth:800,vh=typeof innerHeight==='number'?innerHeight:600;
      const spaceBelow=vh-rect.bottom-12,spaceAbove=rect.top-12;
      const top=spaceBelow>=menuRect.height||spaceBelow>=spaceAbove
        ?Math.min(Math.max(8,rect.bottom+6),Math.max(8,vh-menuRect.height-8))
        :Math.max(8,rect.top-menuRect.height-6);
      const left=Math.max(8,Math.min(rect.left,vw-menuRect.width-8));
      menu.style.top=Math.round(top)+'px';
      menu.style.left=Math.round(left)+'px';
    };
    const open=(viaSelect=false)=>{
      if(select.disabled||select.hidden||trigger.disabled||trigger.hidden)return;
      if(activeFilterDropdown&&activeFilterDropdown!==close)activeFilterDropdown(false);
      activeFilterDropdown=close;
      openedBySelect=viaSelect;
      menu=document.createElement('div');
      menu.className='filter-dropdown-menu';
      menu.setAttribute('role','listbox');
      const baseLabel=select.getAttribute('aria-label');
      if(baseLabel)menu.setAttribute('aria-label',baseLabel);
      renderMenu();
      document.body.append(menu);
      trigger.setAttribute('aria-expanded','true');
      position();
      const onPointerDown=event=>{if(!menu?.contains(event.target)&&!trigger.contains(event.target)&&event.target!==select)close(false);};
      const onKeyDown=event=>{
        if(!menu)return;
        const items=[...menu.querySelectorAll('.filter-dropdown-item:not(:disabled)')];
        if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close(true);}
        else if(event.key==='Tab'){close(false);}
        else if(document.activeElement===select||menu.contains(document.activeElement)){
          const current=highlighted>=0?highlighted:items.indexOf(document.activeElement);
          if(event.key==='ArrowDown'){event.preventDefault();setHighlight(current+1);}
          else if(event.key==='ArrowUp'){event.preventDefault();setHighlight(current<=0?items.length-1:current-1);}
          else if(event.key==='Home'){event.preventDefault();setHighlight(0);}
          else if(event.key==='End'){event.preventDefault();setHighlight(items.length-1);}
          else if((event.key==='Enter'||event.key===' ')&&document.activeElement===select&&highlighted>=0&&items[highlighted]){event.preventDefault();items[highlighted].click();}
        }
      };
      const onResize=()=>{close(false);};
      const onScroll=event=>{if(menu&&event.target instanceof Node&&menu.contains(event.target))return;close(false);};
      document.addEventListener('pointerdown',onPointerDown,true);
      document.addEventListener('keydown',onKeyDown,true);
      window.addEventListener('resize',onResize);
      window.addEventListener('scroll',onScroll,true);
      cleanup=()=>{
        document.removeEventListener('pointerdown',onPointerDown,true);
        document.removeEventListener('keydown',onKeyDown,true);
        window.removeEventListener('resize',onResize);
        window.removeEventListener('scroll',onScroll,true);
      };
      const items=[...menu.querySelectorAll('.filter-dropdown-item:not(:disabled)')];
      const activeIndex=items.findIndex(item=>item.getAttribute('aria-selected')==='true');
      setHighlight(activeIndex>=0?activeIndex:0);
    };
    const sync=()=>{
      const options=[...select.options];
      const selected=select.selectedOptions?.[0]||options.find(option=>option.value===select.value)||options[0];
      const text=selected?.textContent||'';
      if(label.textContent!==text)label.textContent=text;
      trigger.hidden=!!select.hidden;
      trigger.disabled=!!select.disabled;
      if(select.parentElement?.classList?.contains?.('list-mode'))select.parentElement.hidden=!!select.hidden;
      if(trigger.hidden&&menu)close(false);
      trigger.dataset.active=String((select.id==='source-filter'||select.classList.contains('ds-surface'))&&!!select.value&&select.value!=='all');
      const baseLabel=select.getAttribute('aria-label')||'';
      if(baseLabel)trigger.setAttribute('aria-label',text?baseLabel+'：'+text:baseLabel);
      if(menu)renderMenu();
    };
    const scheduleSync=()=>{
      if(typeof requestAnimationFrame!=='function'){sync();return;}
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(sync);
    };
    select.addEventListener('mousedown',event=>{
      if(event.button!==0||select.disabled||select.hidden)return;
      event.preventDefault();
      suppressNextClick=true;
      setTimeout(()=>{suppressNextClick=false;},350);
      select.focus();
      if(menu)close(true);else open(true);
    });
    select.addEventListener('click',event=>{
      event.preventDefault();
      if(suppressNextClick){suppressNextClick=false;return;}
      if(select.disabled||select.hidden)return;
      select.focus();
      if(menu)close(true);else open(true);
    });
    trigger.onclick=event=>{
      event.preventDefault();event.stopPropagation();
      if(menu)close(false);else open(false);
    };
    if(selectDescriptor?.get&&selectDescriptor?.set){
      Object.defineProperty(select,'value',{
        configurable:true,
        get(){return selectDescriptor.get.call(this);},
        set(value){selectDescriptor.set.call(this,value);sync();}
      });
    }
    if(hiddenDescriptor?.get&&hiddenDescriptor?.set){
      Object.defineProperty(select,'hidden',{
        configurable:true,
        get(){return hiddenDescriptor.get.call(this);},
        set(value){hiddenDescriptor.set.call(this,value);sync();}
      });
    }
    if(typeof MutationObserver!=='undefined'){
      new MutationObserver(sync).observe(select,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['hidden','disabled','aria-label']});
    }
    select.addEventListener('change',sync);
    document.addEventListener('bridge-language',scheduleSync);
    sync();
    scheduleSync();
  };
  for(const select of toolbar.querySelectorAll('select'))setup(select);
}
function bindChatListFilterControls(toolbar,options={}){
  if(!toolbar||toolbar.dataset?.filterControlsBound||typeof document==='undefined'||!toolbar.querySelector?.('.list-filters'))return null;
  if(toolbar.dataset)toolbar.dataset.filterControlsBound='1';
  const legacyFilters=toolbar.querySelector('.list-filters');
  legacyFilters.classList.add('list-filters-backing');
  const tt=label=>typeof BridgeI18n!=='undefined'&&BridgeI18n.t?BridgeI18n.t(label):label;
  const svgIcon=(viewBox,paths,extra={})=>{
    if(typeof ComposerIcons!=='undefined'&&typeof extra==='string'){
      const icon=ComposerIcons.createLucide(extra);if(icon)return icon;
    }
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox',viewBox);svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');
    svg.setAttribute('stroke-width',extra?.strokeWidth||'1.85');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');
    svg.setAttribute('aria-hidden','true');
    for(const [tag,attrs] of paths){
      const item=document.createElementNS('http://www.w3.org/2000/svg',tag);
      for(const [k,v] of Object.entries(attrs))item.setAttribute(k,String(v));
      svg.append(item);
    }
    return svg;
  };
  const lucide=(name,strokeWidth='1.85',fallback)=>{
    if(typeof ComposerIcons!=='undefined'){
      const icon=ComposerIcons.createLucide(name,{strokeWidth});
      if(icon)return icon;
    }
    return svgIcon('0 0 24 24',fallback,{strokeWidth});
  };
  const controls=document.createElement('div');controls.className='chat-list-controls';
  const meta=document.createElement('div');meta.className='chat-list-section-meta';
  const sectionTitle=document.createElement('span');sectionTitle.className='chat-list-section-title';
  const activeChips=document.createElement('div');activeChips.className='chat-list-active-chips';activeChips.hidden=true;
  meta.append(sectionTitle,activeChips);
  const actions=document.createElement('div');actions.className='chat-list-section-actions';
  const addButton=document.createElement('button');addButton.type='button';addButton.className='list-add-project-button';
  addButton.append(lucide('folder-plus','1.85',[['path',{d:'M12 10v6'}],['path',{d:'M9 13h6'}],['path',{d:'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'}]]));
  addButton.onclick=()=>{options.onAddProject?.();};
  const filterTrigger=document.createElement('button');filterTrigger.type='button';filterTrigger.className='list-filter-trigger';
  filterTrigger.setAttribute('aria-haspopup','dialog');filterTrigger.setAttribute('aria-expanded','false');
  filterTrigger.append(lucide('sliders-horizontal','1.85',[['line',{x1:'21',x2:'14',y1:'4',y2:'4'}],['line',{x1:'10',x2:'3',y1:'4',y2:'4'}],['line',{x1:'21',x2:'12',y1:'12',y2:'12'}],['line',{x1:'8',x2:'3',y1:'12',y2:'12'}],['line',{x1:'21',x2:'16',y1:'20',y2:'20'}],['line',{x1:'12',x2:'3',y1:'20',y2:'20'}],['line',{x1:'14',x2:'14',y1:'2',y2:'6'}],['line',{x1:'8',x2:'8',y1:'10',y2:'14'}],['line',{x1:'16',x2:'16',y1:'18',y2:'22'}]]));
  actions.append(addButton,filterTrigger);controls.append(meta,actions);toolbar.append(controls);

  let popover=null,cleanup=null,expandedSection=null,advancedOpen=false;
  const sortLabel=mode=>mode==='manual'?'手动排序':mode==='name'?'按名称':'最近活跃';
  const modeSummaryLabel=mode=>mode==='project'?'项目':'最近交互';
  const position=()=>{
    if(!popover)return;
    const rect=filterTrigger.getBoundingClientRect();
    const vw=typeof innerWidth==='number'?innerWidth:800,vh=typeof innerHeight==='number'?innerHeight:600;
    const popRect=popover.getBoundingClientRect();
    const width=popRect.width||244,height=popRect.height||220;
    const spaceBelow=vh-rect.bottom-12,spaceAbove=rect.top-12;
    const top=spaceBelow>=height||spaceBelow>=spaceAbove
      ?Math.min(Math.max(8,rect.bottom+8),Math.max(8,vh-height-8))
      :Math.max(8,rect.top-height-8);
    const preferredLeft=vw>720?rect.left-8:rect.right-width;
    const left=Math.max(8,Math.min(preferredLeft,vw-width-8));
    popover.style.top=Math.round(top)+'px';
    popover.style.left=Math.round(left)+'px';
  };
  const close=(restoreFocus=false)=>{
    if(!popover)return;
    const current=popover;popover=null;
    filterTrigger.setAttribute('aria-expanded','false');
    cleanup?.();cleanup=null;
    current.remove();
    if(activeFilterDropdown===close)activeFilterDropdown=null;
    if(restoreFocus)filterTrigger.focus();
  };
  const sync=()=>{
    const listMode=options.getListMode?.()||'recent';
    const sortMode=options.getSortMode?.()||'recent';
    const archived=!!options.getArchived?.();
    const sourceSelect=options.getSourceSelect?.();
    const showSource=!!(sourceSelect&&!sourceSelect.hidden&&sourceSelect.options?.length>1);
    const sourceValue=showSource?(sourceSelect.value||'all'):'all';
    const addLabel=tt('新增项目'),filterLabel=tt('筛选设置');
    addButton.setAttribute('aria-label',addLabel);addButton.title=addLabel;
    addButton.hidden=options.canAddProject?.()===false;
    filterTrigger.setAttribute('aria-label',filterLabel);filterTrigger.title=filterLabel;
    sectionTitle.textContent=tt(listMode==='project'?'项目':'会话');
    const chips=[];
    if(sortMode!=='recent')chips.push(tt(sortLabel(sortMode)));
    if(showSource&&sourceValue&&sourceValue!=='all'){
      const opt=[...sourceSelect.options].find(o=>o.value===sourceValue);
      if(opt?.textContent)chips.push(opt.textContent);
    }
    if(archived)chips.push(tt('已归档'));
    activeChips.replaceChildren(...chips.map(text=>{const s=document.createElement('span');s.className='chat-list-active-chip';s.textContent=text;return s;}));
    activeChips.hidden=!chips.length;
    filterTrigger.dataset.filtered=String(chips.length>0);
    if(popover)renderPopover();
  };
  const createSwitch=(checked,labelText,onToggle)=>{
    const btn=document.createElement('button');btn.type='button';btn.className='lfp-switch';
    btn.setAttribute('role','switch');btn.setAttribute('aria-checked',String(!!checked));
    btn.setAttribute('aria-label',labelText);
    const thumb=document.createElement('span');thumb.className='lfp-switch-thumb';
    btn.append(thumb);
    btn.onclick=event=>{event.preventDefault();event.stopPropagation();onToggle();};
    return btn;
  };
  const createChoiceList=(items,currentVal,onChoose)=>{
    const list=document.createElement('div');list.className='lfp-sublist';list.setAttribute('role','radiogroup');
    for(const [val,text] of items){
      const item=document.createElement('button');item.type='button';item.className='lfp-choice';
      item.setAttribute('role','radio');item.setAttribute('aria-checked',String(val===currentVal));
      const label=document.createElement('span');label.textContent=text;
      const check=document.createElement('span');check.className='lfp-check';check.setAttribute('aria-hidden','true');
      check.append(lucide('check','2.2',[['path',{d:'M20 6 9 17l-5-5'}]]));
      item.append(label,check);
      item.onclick=event=>{event.preventDefault();event.stopPropagation();onChoose(val);};
      list.append(item);
    }
    return list;
  };
  function renderPopover(){
    if(!popover)return;
    const listMode=options.getListMode?.()||'recent';
    const sortMode=options.getSortMode?.()||'recent';
    const archived=!!options.getArchived?.();
    const sourceSelect=options.getSourceSelect?.();
    const showSource=!!(sourceSelect&&!sourceSelect.hidden&&sourceSelect.options?.length>1);
    const nodes=[];

    // 1. 分组方式
    const groupRow=document.createElement('button');groupRow.type='button';groupRow.className='lfp-row';
    groupRow.setAttribute('aria-expanded',String(expandedSection==='group'));
    const groupTitle=document.createElement('span');groupTitle.className='lfp-row-label';groupTitle.textContent=tt('分组方式');
    const groupVal=document.createElement('span');groupVal.className='lfp-row-value';
    groupVal.append(document.createTextNode(tt(modeSummaryLabel(listMode))),lucide('chevron-right','2',[['path',{d:'m9 18 6-6-6-6'}]]));
    groupVal.lastElementChild.classList.add('lfp-chevron');
    groupRow.append(groupTitle,groupVal);
    groupRow.onclick=()=>{expandedSection=expandedSection==='group'?null:'group';renderPopover();position();};
    nodes.push(groupRow);
    if(expandedSection==='group'){
      nodes.push(createChoiceList([['project',tt('按项目')],['recent',tt('最近交互')]],listMode,val=>{
        expandedSection=null;
        if(options.getListMode?.()!==val)options.setListMode?.(val);
        sync();position();
      }));
    }

    // 2. 排序方式
    const sortRow=document.createElement('button');sortRow.type='button';sortRow.className='lfp-row';
    sortRow.setAttribute('aria-expanded',String(expandedSection==='sort'));
    const sortTitle=document.createElement('span');sortTitle.className='lfp-row-label';sortTitle.textContent=tt('排序方式');
    const sortVal=document.createElement('span');sortVal.className='lfp-row-value';
    sortVal.append(document.createTextNode(tt(sortLabel(sortMode))),lucide('chevron-right','2',[['path',{d:'m9 18 6-6-6-6'}]]));
    sortVal.lastElementChild.classList.add('lfp-chevron');
    sortRow.append(sortTitle,sortVal);
    sortRow.onclick=()=>{expandedSection=expandedSection==='sort'?null:'sort';renderPopover();position();};
    nodes.push(sortRow);
    if(expandedSection==='sort'){
      nodes.push(createChoiceList([['recent',tt('最近活跃')],['manual',tt('手动排序')],['name',tt('按名称')]],sortMode,val=>{
        expandedSection=null;
        if(options.getSortMode?.()!==val)options.setSortMode?.(val);
        sync();position();
      }));
    }

    // 3. 仅已归档
    const archiveRow=document.createElement('div');archiveRow.className='lfp-row lfp-row-static';
    archiveRow.onclick=event=>{if(event.target.closest('.lfp-switch'))return;options.setArchived?.(!archived);sync();};
    const archiveTitle=document.createElement('span');archiveTitle.className='lfp-row-label';archiveTitle.textContent=tt('仅已归档');
    const archiveSwitch=createSwitch(archived,tt('仅已归档'),()=>{options.setArchived?.(!archived);sync();});
    archiveRow.append(archiveTitle,archiveSwitch);
    nodes.push(archiveRow);

    // 4. 分割线 + 高级
    const divider=document.createElement('div');divider.className='lfp-divider';divider.setAttribute('role','separator');
    nodes.push(divider);

    const advRow=document.createElement('button');advRow.type='button';advRow.className='lfp-row lfp-row-advanced';
    advRow.setAttribute('aria-expanded',String(advancedOpen));
    const advTitle=document.createElement('span');advTitle.className='lfp-row-label';advTitle.textContent=tt('高级');
    const advChevron=lucide('chevron-down','2',[['path',{d:'m6 9 6 6 6-6'}]]);advChevron.classList.add('lfp-chevron');
    advRow.append(advTitle,advChevron);
    advRow.onclick=()=>{advancedOpen=!advancedOpen;renderPopover();position();};
    nodes.push(advRow);

    if(advancedOpen){
      const body=document.createElement('div');body.className='lfp-advanced-body';
      if(showSource){
        const srcGroup=document.createElement('div');srcGroup.className='lfp-adv-block';
        const srcLabel=document.createElement('div');srcLabel.className='lfp-adv-label';srcLabel.textContent=tt('会话类型');
        const pills=document.createElement('div');pills.className='lfp-pills';
        for(const opt of sourceSelect.options){
          const pill=document.createElement('button');pill.type='button';pill.className='lfp-pill';
          pill.setAttribute('aria-pressed',String(opt.value===sourceSelect.value));
          pill.textContent=opt.textContent||'';
          pill.onclick=()=>{
            if(sourceSelect.value===opt.value)return;
            sourceSelect.value=opt.value;
            sourceSelect.dispatchEvent(new Event('change',{bubbles:true}));
            sync();position();
          };
          pills.append(pill);
        }
        srcGroup.append(srcLabel,pills);body.append(srcGroup);
      }
      const densityEl=document.getElementById('appearance-list-density');
      if(densityEl){
        const denGroup=document.createElement('div');denGroup.className='lfp-adv-block';
        const denLabel=document.createElement('div');denLabel.className='lfp-adv-label';denLabel.textContent=tt('列表间距');
        const seg=document.createElement('div');seg.className='lfp-segmented';
        for(const [val,label] of [['compact','紧凑'],['standard','标准'],['relaxed','宽松']]){
          const segBtn=document.createElement('button');segBtn.type='button';segBtn.className='lfp-seg-btn';
          segBtn.setAttribute('aria-pressed',String(densityEl.value===val));
          segBtn.textContent=tt(label);
          segBtn.onclick=()=>{
            if(densityEl.value===val)return;
            densityEl.value=val;densityEl.onchange?.();sync();
          };
          seg.append(segBtn);
        }
        denGroup.append(denLabel,seg);body.append(denGroup);
      }
      const activityEl=document.getElementById('appearance-activity');
      if(activityEl){
        const row=document.createElement('div');row.className='lfp-adv-toggle';
        const span=document.createElement('span');span.textContent=tt('运行状态标识');
        const sw=createSwitch(activityEl.checked,tt('运行状态标识'),()=>{activityEl.checked=!activityEl.checked;activityEl.onchange?.();sync();});
        row.onclick=e=>{if(!e.target.closest('.lfp-switch'))sw.click();};
        row.append(span,sw);body.append(row);
      }
      const computerEl=document.getElementById('appearance-computer');
      if(computerEl){
        const row=document.createElement('div');row.className='lfp-adv-toggle';
        const span=document.createElement('span');span.textContent=tt('显示连接的电脑');
        const sw=createSwitch(computerEl.checked,tt('显示连接的电脑'),()=>{computerEl.checked=!computerEl.checked;computerEl.onchange?.();sync();});
        row.onclick=e=>{if(!e.target.closest('.lfp-switch'))sw.click();};
        row.append(span,sw);body.append(row);
      }
      const moreBtn=document.createElement('button');moreBtn.type='button';moreBtn.className='lfp-more-link';
      moreBtn.textContent=tt('更多列表设置…');
      moreBtn.onclick=()=>{close(false);if(window.BridgeSettingsDialog)window.BridgeSettingsDialog.open('reading');else{document.getElementById('appearance-dialog')?.showModal?.();window.loadNotificationDefaults?.();}};
      body.append(moreBtn);
      nodes.push(body);
    }
    popover.replaceChildren(...nodes);
  }
  const open=()=>{
    if(popover){close(false);return;}
    if(activeFilterDropdown&&activeFilterDropdown!==close)activeFilterDropdown(false);
    activeFilterDropdown=close;
    popover=document.createElement('div');popover.className='list-filter-popover';popover.setAttribute('role','dialog');
    popover.setAttribute('aria-label',tt('筛选设置'));
    renderPopover();
    document.body.append(popover);
    filterTrigger.setAttribute('aria-expanded','true');
    position();
    const onPointerDown=event=>{if(!popover?.contains(event.target)&&!filterTrigger.contains(event.target))close(false);};
    const onKeyDown=event=>{if(popover&&event.key==='Escape'){event.preventDefault();event.stopPropagation();close(true);}};
    const onResize=()=>position();
    const onScroll=event=>{if(popover&&event.target instanceof Node&&popover.contains(event.target))return;close(false);};
    document.addEventListener('pointerdown',onPointerDown,true);
    document.addEventListener('keydown',onKeyDown,true);
    window.addEventListener('resize',onResize);
    window.addEventListener('scroll',onScroll,true);
    cleanup=()=>{
      document.removeEventListener('pointerdown',onPointerDown,true);
      document.removeEventListener('keydown',onKeyDown,true);
      window.removeEventListener('resize',onResize);
      window.removeEventListener('scroll',onScroll,true);
    };
  };
  filterTrigger.onclick=event=>{event.preventDefault();event.stopPropagation();open();};
  document.addEventListener('bridge-language',sync);
  document.addEventListener('bridge-appearance-change',sync);
  window.addEventListener?.('bridge-list-preferences-change',sync);
  sync();
  return {sync,close,open,trigger:filterTrigger,addButton};
}
const BridgeProjectOrder=(()=>{
  const PREFIX='bridge-project-order:';
  let activeDrag=null;
  const storage=()=>typeof localStorage!=='undefined'?localStorage:null;
  const tt=label=>typeof BridgeI18n!=='undefined'&&BridgeI18n.t?BridgeI18n.t(label):label;
  const get=provider=>{
    try{const v=JSON.parse(storage()?.getItem(PREFIX+(provider||'codex'))||'[]');return Array.isArray(v)?v.filter(x=>typeof x==='string'):[];}
    catch{return [];}
  };
  const set=(provider,keys)=>{
    const clean=[...new Set((keys||[]).filter(x=>typeof x==='string'))];
    try{storage()?.setItem(PREFIX+(provider||'codex'),JSON.stringify(clean));}catch{}
    if(typeof CustomEvent==='function')window?.dispatchEvent?.(new CustomEvent('bridge-project-order-change',{detail:{provider,keys:clean}}));
    return clean;
  };
  const move=(provider,allKeys,key,delta)=>{
    const order=[...new Set(allKeys||[])],idx=order.indexOf(key),target=idx+delta;
    if(idx<0||target<0||target>=order.length)return order;
    [order[idx],order[target]]=[order[target],order[idx]];
    return set(provider,order);
  };
  const moveBefore=(provider,allKeys,sourceKey,targetKey,placeAfter=false)=>{
    if(!sourceKey||!targetKey||sourceKey===targetKey)return allKeys||[];
    const order=[...new Set(allKeys||[])],src=order.indexOf(sourceKey);
    if(src<0)return order;
    order.splice(src,1);
    const dst=order.indexOf(targetKey);
    if(dst<0)return order;
    order.splice(placeAfter?dst+1:dst,0,sourceKey);
    return set(provider,order);
  };
  const compareGroups=(provider,sortMode,a,b)=>{
    const ua=Number(!!a.unassigned)-Number(!!b.unassigned);if(ua)return ua;
    if(sortMode==='name'){
      return String(a.name||'').localeCompare(String(b.name||''),undefined,{numeric:true,sensitivity:'base'})||((b.recency||0)-(a.recency||0))||String(a.key||'').localeCompare(String(b.key||''));
    }
    if(sortMode==='manual'){
      const order=get(provider),ia=order.indexOf(a.key),ib=order.indexOf(b.key);
      const ra=ia>=0?ia:Number.MAX_SAFE_INTEGER,rb=ib>=0?ib:Number.MAX_SAFE_INTEGER;
      if(ra!==rb)return ra-rb;
    }
    return ((b.recency||0)-(a.recency||0))||String(a.key||'').localeCompare(String(b.key||''));
  };
  const stamp=provider=>JSON.stringify(get(provider));
  const bindGroupReorder=(detailsEl,summaryEl,{provider,key,allKeys,onReorder})=>{
    if(!detailsEl||!summaryEl||typeof document==='undefined')return;
    const keys=[...new Set(allKeys||[])],idx=keys.indexOf(key);
    summaryEl.draggable=true;
    summaryEl.addEventListener('dragstart',event=>{
      activeDrag={provider,key};
      detailsEl.classList.add('is-dragging');
      if(event.dataTransfer){event.dataTransfer.effectAllowed='move';try{event.dataTransfer.setData('text/plain',key);}catch{}}
    });
    detailsEl.addEventListener('dragover',event=>{
      if(!activeDrag||activeDrag.provider!==provider||activeDrag.key===key)return;
      event.preventDefault();
      const rect=detailsEl.getBoundingClientRect();
      const after=event.clientY>rect.top+rect.height/2;
      detailsEl.dataset.dropPosition=after?'after':'before';
    });
    detailsEl.addEventListener('dragleave',event=>{
      if(!detailsEl.contains(event.relatedTarget))delete detailsEl.dataset.dropPosition;
    });
    detailsEl.addEventListener('drop',event=>{
      if(!activeDrag||activeDrag.provider!==provider||activeDrag.key===key)return;
      event.preventDefault();
      const after=detailsEl.dataset.dropPosition==='after',src=activeDrag.key;
      delete detailsEl.dataset.dropPosition;
      activeDrag=null;
      moveBefore(provider,keys,src,key,after);
      onReorder?.();
    });
    summaryEl.addEventListener('dragend',()=>{
      activeDrag=null;
      detailsEl.classList.remove('is-dragging');
      delete detailsEl.dataset.dropPosition;
      document.querySelectorAll('.project-group.is-dragging,.project-group[data-drop-position]').forEach(el=>{
        el.classList.remove('is-dragging');delete el.dataset.dropPosition;
      });
    });
    const wrap=document.createElement('span');wrap.className='project-group-reorder';
    for(const [delta,symbol,label,disabled] of [[-1,'↑','向上移动项目',idx<=0],[1,'↓','向下移动项目',idx<0||idx>=keys.length-1]]){
      const btn=document.createElement('button');btn.type='button';btn.className='project-group-move';
      btn.textContent=symbol;btn.disabled=disabled;
      btn.setAttribute('aria-label',tt(label));btn.title=tt(label);
      btn.onclick=event=>{event.preventDefault();event.stopPropagation();if(disabled)return;move(provider,keys,key,delta);onReorder?.();};
      wrap.append(btn);
    }
    summaryEl.append(wrap);
  };
  return {get,set,move,moveBefore,compareGroups,stamp,bindGroupReorder};
})();
if(typeof window!=='undefined')window.BridgeProjectOrder=BridgeProjectOrder;

const BridgeAddedProjects=(()=>{
  const KEY='bridge-added-projects-v1';
  const storage=()=>typeof localStorage!=='undefined'?localStorage:null;
  const normCwd=cwd=>{
    const s=String(cwd||'').trim().replace(/\\/g,'/');
    const cleaned=s.length>1&&!/^[A-Za-z]:\/$/.test(s)?s.replace(/\/+$/,''):s;
    return /^[A-Za-z]:(?:\/|$)/.test(cleaned)?cleaned.toLowerCase():cleaned;
  };
  const readAll=()=>{
    try{const v=JSON.parse(storage()?.getItem(KEY)||'{}');return v&&typeof v==='object'&&!Array.isArray(v)?v:{};}
    catch{return {};}
  };
  const writeAll=map=>{try{storage()?.setItem(KEY,JSON.stringify(map));}catch{}};
  const list=provider=>{const rows=readAll()[provider||'codex'];return Array.isArray(rows)?rows.map(r=>({...r})):[];};
  const add=(provider,entry)=>{
    const p=provider||'codex',map=readAll(),rows=Array.isArray(map[p])?[...map[p]]:[];
    const host=entry.host||'local',nc=normCwd(entry.cwd);
    const nextEntry={projectKey:entry.projectKey,host,hostLabel:entry.hostLabel||'',cwd:entry.cwd||'',projectName:entry.projectName||'',...(entry.kind?{kind:entry.kind}:{}),...(entry.surface?{surface:entry.surface}:{}),...(entry.environment?{environment:entry.environment}:{}),addedAt:entry.addedAt||Date.now()};
    const filtered=rows.filter(r=>r.projectKey!==nextEntry.projectKey&&!(nc&&(r.host||'local')===host&&normCwd(r.cwd)===nc));
    filtered.unshift(nextEntry);
    map[p]=filtered;
    writeAll(map);
    if(typeof CustomEvent==='function')window?.dispatchEvent?.(new CustomEvent('bridge-added-projects-change',{detail:{provider:p,rows:filtered}}));
    return nextEntry;
  };
  const remove=(provider,projectKey)=>{
    const p=provider||'codex',map=readAll(),rows=Array.isArray(map[p])?map[p]:[];
    const filtered=rows.filter(r=>r.projectKey!==projectKey);
    if(filtered.length)map[p]=filtered;else delete map[p];
    writeAll(map);
    if(typeof CustomEvent==='function')window?.dispatchEvent?.(new CustomEvent('bridge-added-projects-change',{detail:{provider:p,rows:filtered}}));
  };
  const filterUnmatched=(provider,existingEntries)=>{
    const keySet=new Set(),cwdSet=new Set();
    for(const item of existingEntries||[]){
      if(item?.projectKey)keySet.add(item.projectKey);
      if(item?.key)keySet.add(item.key);
      const nc=normCwd(item?.cwd);
      if(nc)cwdSet.add((item?.host||'local')+'|'+nc);
    }
    return list(provider).filter(item=>{
      if(keySet.has(item.projectKey))return false;
      const nc=normCwd(item.cwd);
      if(nc&&cwdSet.has((item.host||'local')+'|'+nc))return false;
      return true;
    });
  };
  const stamp=provider=>JSON.stringify(list(provider));
  return {normCwd,list,add,remove,filterUnmatched,stamp};
})();
if(typeof window!=='undefined')window.BridgeAddedProjects=BridgeAddedProjects;

function chatProjectSummary(node,project,row,count=0){
  const summary=node('summary'),icon=node('span','project-group-icon'),name=node('span','project-group-name',project);
  icon.setAttribute('aria-hidden','true');name.title=project;summary.append(icon,name);
  if(Number.isInteger(count)&&count>0){const total=node('span','project-group-count',String(count));total.setAttribute('aria-hidden','true');summary.append(total);}
  const host=row.host||'local',remote=host!=='local'&&!host.startsWith('codex:')&&!host.startsWith('wsl:')&&row.runtime!=='wsl'&&row.access?.runtime!=='wsl';
  const wsl=row.runtime==='wsl'||row.access?.runtime==='wsl'||host.startsWith('wsl:');
  if(remote||wsl){if(remote)icon.classList.add('remote');const label=node('span','project-group-host',row.hostLabel||host);label.title=(remote?'SSH':'WSL')+' · '+(row.hostLabel||host);summary.append(label);}
  return summary;
}
function isCodexEntry(id){return typeof id==='string'&&/^(?:wsl|codex):[0-9a-f]{32}$/.test(id);}
function isCodexClient(id){return id==='codex'||isCodexEntry(id);}
function clientShortName(id,name){
  return id==='antigravity'&&name==='Antigravity'?'AGY':name;
}

// Keep the pressed text node alive across status refreshes. Replacing it
// between pointerdown and pointerup can cancel the click in WebKit.
function updateNavigationLabel(node,label){
  if(node.textContent!==label)node.textContent=label;
}

class ClientNavigation {
  constructor({view,request,notify}) {
    Object.assign(this,{view,request,notify});this.clients=[];this.revision=0;this.pending=new Set();this.restoreClientSelection();
    this.heading=document.querySelector('#sidebar .list-heading');this.sidebar=document.getElementById('sidebar');
    this.listToggle=document.createElement('button');this.listToggle.type='button';this.listToggle.className='chat-list-toggle';this.view.list.id='desktop-chat-list';this.listToggle.setAttribute('aria-controls','sidebar desktop-chat-list');this.listToggle.onclick=()=>{this.preference('chat-list-collapsed',!this.preference('chat-list-collapsed',undefined,false));this.paintChatList();};document.getElementById('app').append(this.listToggle);
    this.footer=document.querySelector('.sidebar-foot');this.footer.classList.add('client-functions');
    this.navigation=document.createElement('div');this.navigation.className='client-navigation';this.sidebar.append(this.navigation);this.navigation.append(this.footer);
    document.addEventListener('bridge-channels-ready',()=>{if(this.clientPicker)this.clientPicker.disabled=false;});
    this.switcher=document.createElement('nav');this.switcher.className='client-switch';this.switcher.dataset.i18nAriaLabel='切换应用';this.switcher.setAttribute('aria-label',BridgeI18n.t('切换应用'));this.switchDock=document.createElement('div');this.switchDock.className='client-switch-dock';this.switchToggle=document.createElement('button');this.switchToggle.type='button';this.switchToggle.className='plain';this.switchToggle.id='client-switch-toggle';this.switcher.id='client-switch';this.switchToggle.setAttribute('aria-controls',this.switcher.id);this.switchToggle.onclick=()=>{if(this.switchToggle.hidden)return;this.preference('switch-collapsed',!this.preference('switch-collapsed',undefined,false));this.paint();document.getElementById('appearance-dialog').close();};this.switchDock.append(this.switcher);this.navigation.append(this.switchDock);
    document.getElementById('harness-open').hidden=true;
    this.footer.querySelector(':scope > span')?.remove();
    const make=(label,action)=>{const b=document.createElement('button');b.type='button';b.className='plain';b.dataset.i18n=label;b.textContent=BridgeI18n.t(label);b.onclick=action;return b;};
    this.manage=make('应用管理',()=>this.openManager());this.manage.id='clients-button';
    this.home=document.createElement('a');this.home.className='plain';this.home.textContent=BridgeI18n.t('返回电脑列表');this.home.dataset.i18nAriaLabel='返回电脑列表';this.home.setAttribute('aria-label',BridgeI18n.t('返回电脑列表'));this.home.id='computers-button';
    this.footer.append(this.manage,this.home);this.syncHome();
    this._lastNativeLayout=BridgeHost.hasNativeLayout();
    new MutationObserver(()=>{const native=BridgeHost.hasNativeLayout();this.syncHome();if(native!==this._lastNativeLayout){this._lastNativeLayout=native;this.paint();}}).observe(document.documentElement,{attributes:true,attributeFilter:['class']});
    document.getElementById('logout').hidden=true;
    this.badge=document.createElement('span');this.badge.className='client-badge';
    const headingTitle=this.heading.querySelector('h2');this.clientPicker=document.createElement('button');this.clientPicker.type='button';this.clientPicker.className='client-picker plain';this.clientPicker.setAttribute('aria-haspopup','dialog');this.clientPicker.setAttribute('aria-expanded','false');this.clientPicker.append(this.badge);headingTitle.replaceChildren(this.clientPicker);this.clientPicker.onclick=()=>this.openClientPicker();
    this.switchPosition=0;this.switchNodes=new Map();
    this.switcher.addEventListener('scroll',()=>{if(this.restoringSwitch||!this.switcher.clientWidth)return;this.switchPosition=this.switcher.scrollLeft;this.paintSwitchOverflow();},{passive:true});
    for(const [direction,label,symbol] of [[-1,'向左滚动应用','‹'],[1,'向右滚动应用','›']]){const arrow=document.createElement('button');arrow.type='button';arrow.className='client-switch-arrow '+(direction<0?'previous':'next');arrow.textContent=symbol;arrow.dataset.i18nAriaLabel=label;arrow.setAttribute('aria-label',BridgeI18n.t(label));arrow.hidden=true;arrow.onclick=()=>this.switcher.scrollBy({left:direction*this.switcher.clientWidth*.7,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});this.switchDock.append(arrow);}
    for(const event of ['pointerdown','touchstart','wheel','keydown'])this.switcher.addEventListener(event,()=>{cancelAnimationFrame(this.switchFrame);this.restoringSwitch=false;this.switchPosition=this.switcher.scrollLeft;},{passive:true});
    this.switchResize=typeof ResizeObserver==='undefined'?null:new ResizeObserver(()=>this.restoreSwitchPosition());this.switchResize?.observe(this.switcher);
    this.computer=document.getElementById('connected-computer');this.computerName=document.getElementById('computer-name');
    const more=this.heading.querySelector('.appearance-button')||make('•••',()=>{});
    const moreSvg=typeof ComposerIcons!=='undefined'?ComposerIcons.createLucide('ellipsis',{strokeWidth:'2'}):null;
    if(moreSvg)more.replaceChildren(moreSvg);else more.textContent='•••';
    more.className='list-more appearance-button plain';more.dataset.i18nAriaLabel='快捷菜单';more.setAttribute('aria-label',BridgeI18n.t('快捷菜单'));more.setAttribute('aria-haspopup','menu');more.setAttribute('aria-expanded','false');more.onclick=()=>this.openMoreMenu(more);this.heading.append(more);
    this.moreButton=more;
    window.BridgeOpenMoreMenu=anchor=>this.openMoreMenu(anchor||this.moreButton);
    this.heading.addEventListener('click',e=>{if(e.target.closest('#new-chat')&&!isCodexClient(this.provider)){e.preventDefault();e.stopImmediatePropagation();if(this.clients.find(row=>row.id===this.provider)?.capabilities?.create===false){notify('请先在原 App 中创建聊天');return;}if(this.provider)this.view.create().catch(error=>notify(error.message));}},true);
    const settings=document.getElementById('appearance-dialog');this.settingsDialog=settings;
    const preferences=document.getElementById('appearance-activity').closest('fieldset');
    const bottomShortcutRows=[];
    for(const [key,label] of [['clients','应用管理']]){const row=document.createElement('label'),box=document.createElement('input');row.className='display-option';box.type='checkbox';box.id='appearance-'+key;box.checked=this.preference(key);box.onchange=()=>{this.preference(key,box.checked);this.paint();};const caption=document.createElement('span');caption.dataset.i18n=label;caption.textContent=BridgeI18n.t(label);row.append(caption,box);bottomShortcutRows.push(row);}
    const oldShortcuts=document.getElementById('appearance-accounts').closest('fieldset');
    for(const [id,label] of [['appearance-accounts','账号管理'],['appearance-pushplus','显示第三方通知入口']]){const row=document.getElementById(id).closest('label'),caption=row.querySelector('span');caption.dataset.i18n=label;caption.textContent=BridgeI18n.t(label);bottomShortcutRows.push(row);}
    if(BridgeHost.isLegacySharedRelay())document.getElementById('appearance-pushplus').closest('label').hidden=true;
    oldShortcuts.hidden=true;
    this.settingsActions=document.createElement('div');this.settingsActions.className='settings-action-row';settings.querySelector('.picker-head').after(this.settingsActions);this.settingsActions.append(this.switchToggle);
    const switchPreferences=document.createElement('fieldset');switchPreferences.className='appearance-section';
    const switchHint=document.createElement('p');switchHint.className='muted';switchHint.dataset.i18n='隐藏图标不关闭应用，仍可在应用管理中打开聊天。';switchHint.textContent=BridgeI18n.t('隐藏图标不关闭应用，仍可在应用管理中打开聊天。');switchPreferences.append(switchHint);preferences.after(switchPreferences);this.switchPreferences=switchPreferences;
    const swipeRow=document.createElement('label'),swipeBox=document.createElement('input'),swipeCaption=document.createElement('span');swipeRow.className='display-option settings-touch-only';swipeBox.type='checkbox';swipeBox.id='appearance-swipe-clients';swipeBox.checked=this.preference('swipe-clients',undefined,true);swipeBox.onchange=()=>{this.preference('swipe-clients',swipeBox.checked);this.cancelListSwipe();};swipeCaption.dataset.i18n='左右滑动切换应用';swipeCaption.textContent=BridgeI18n.t('左右滑动切换应用');swipeRow.append(swipeCaption,swipeBox);this.bindListGestures();
    const applications=make('应用管理',()=>{settings.close();this.openManager();});applications.dataset.i18nAriaLabel='应用管理';applications.setAttribute('aria-label',BridgeI18n.t('应用管理'));this.settingsClientsButton=applications;this.account=document.getElementById('accounts-button');this.notifications=document.getElementById('pushplus-settings');this.settingsAccounts=make('账号管理',()=>{settings.close();this.account?.click();});this.settingsAccounts.removeAttribute('data-i18n');this.settingsAccounts.dataset.i18nAriaLabel='账号管理';this.settingsAccounts.setAttribute('aria-label',BridgeI18n.t('账号管理'));this.settingsNotifications=make('第三方通知',()=>{if(BridgeHost.isLegacySharedRelay())return;settings.close();this.notifications.click();});this.settingsNotifications.removeAttribute('data-i18n');this.settingsNotifications.dataset.i18nAriaLabel='第三方通知';this.settingsNotifications.setAttribute('aria-label',BridgeI18n.t('第三方通知'));this.settingsActions.append(this.settingsAccounts,applications,this.settingsNotifications,document.getElementById('open-session-diagnostics'));
    const desktopFooterRow=document.createElement('label'),desktopFooterBox=document.createElement('input'),desktopFooterCaption=document.createElement('span');desktopFooterRow.className='display-option';desktopFooterBox.type='checkbox';desktopFooterBox.id='appearance-desktop-footer';desktopFooterBox.checked=this.preference('desktop-footer',undefined,false);desktopFooterBox.onchange=()=>{this.preference('desktop-footer',desktopFooterBox.checked);this.paint();};desktopFooterCaption.dataset.i18n='桌面端显示侧栏底栏';desktopFooterCaption.textContent=BridgeI18n.t('桌面端显示侧栏底栏');desktopFooterRow.append(desktopFooterCaption,desktopFooterBox);this.desktopFooterRow=desktopFooterRow;this.desktopFooterBox=desktopFooterBox;
    const mobileSwitchRow=document.createElement('label'),mobileSwitchBox=document.createElement('input'),mobileSwitchCaption=document.createElement('span');
    mobileSwitchRow.className='display-option';mobileSwitchBox.type='checkbox';mobileSwitchBox.id='appearance-mobile-switch';
    mobileSwitchBox.checked=!this.preference('switch-collapsed',undefined,false);
    mobileSwitchBox.onchange=()=>{this.preference('switch-collapsed',!mobileSwitchBox.checked);this.paint();};
    mobileSwitchCaption.dataset.i18n='底部应用切换栏';mobileSwitchCaption.textContent=BridgeI18n.t('底部应用切换栏');
    mobileSwitchRow.append(mobileSwitchCaption,mobileSwitchBox);this.mobileSwitchRow=mobileSwitchRow;this.mobileSwitchBox=mobileSwitchBox;
    const mobileShortcutsRow=document.createElement('label'),mobileShortcutsBox=document.createElement('input'),mobileShortcutsCaption=document.createElement('span');
    mobileShortcutsRow.className='display-option';mobileShortcutsBox.type='checkbox';mobileShortcutsBox.id='appearance-mobile-shortcuts';
    mobileShortcutsBox.checked=this.preference('mobile-footer-actions',undefined,false);
    mobileShortcutsBox.onchange=()=>{this.preference('mobile-footer-actions',mobileShortcutsBox.checked);this.paint();};
    mobileShortcutsCaption.dataset.i18n='底部快捷入口';mobileShortcutsCaption.textContent=BridgeI18n.t('底部快捷入口');
    mobileShortcutsRow.append(mobileShortcutsCaption,mobileShortcutsBox);this.mobileShortcutsRow=mobileShortcutsRow;this.mobileShortcutsBox=mobileShortcutsBox;
    const messageAction=document.getElementById('open-message-management'),oldMessageRow=messageAction.parentElement;
    this.settingsActions.append(...['cli-connections-button','history-transfer-open','transfer-usage','open-chat-customization','open-suggestion-settings','open-message-management','open-read-diagnostics'].map(id=>document.getElementById(id)));
    const markRead=make('全部已读',async()=>{
      if(!this.provider||markRead.disabled)return;
      markRead.disabled=true;
      try{await this.markAllRead();}finally{markRead.disabled=false;}
    });
    markRead.id='mark-all-read';markRead.hidden=true;this.heading.querySelector('.list-actions').prepend(markRead);
    this.view.onIndicatorsChanged=()=>this.syncReadAction();
    if(!oldMessageRow.children.length)oldMessageRow.remove();
    this.initSettingsDialog(settings,{preferences,oldShortcuts,switchPreferences,bottomShortcutRows,swipeRow,desktopFooterRow,mobileSwitchRow,mobileShortcutsRow});
    this.bindSettingsShortcut();
    window.matchMedia?.('(max-width: 720px)')?.addEventListener?.('change',()=>this.paint());
    // Older native shells move these controls after page load. Keep the new
    // two-row navigation intact while preserving their native home action.
    const restore=()=>{
      if(this.footer.parentElement!==this.navigation)this.navigation.prepend(this.footer);
      this.footer.querySelector('a[href="codexbridge://home"]:not(#computers-button)')?.remove();
      if(this.notifications.parentElement!==this.footer)this.footer.insertBefore(this.notifications,this.manage);
    };
    new MutationObserver(restore).observe(document.body,{childList:true});
    new MutationObserver(restore).observe(settings,{childList:true});
    document.querySelector('#chat .chat-info').before(this.icon('codex'));
    new MutationObserver(()=>document.body.classList.toggle('gateway-authenticated',!document.getElementById('app').hidden)).observe(document.getElementById('app'),{attributes:true,attributeFilter:['hidden']});
    document.addEventListener('bridge-language',()=>{this.paint();BridgeI18n.apply();});
    window.BridgeUpdates?.listen({kind:'clients'},()=>this.refresh({silent:true}),{
      active:()=>!document.getElementById('app').hidden&&!this.hasUncertain(),
    });this.paint();
  }
  syncHome(){
    const native=BridgeHost.hasNativeLayout();
    this.home.hidden=!native&&!window.BridgeCloudWeb;
    this.home.href=native?'codexbridge://home':'/';
  }
  restoreClientSelection(){
    this.provider=localStorage.getItem('bridge-client')||'codex';const requested=new URLSearchParams(location.search).get('client');
    if(requested&&/^[a-z][a-z0-9:-]*$/.test(requested))this.provider=requested;
    if(isCodexEntry(this.provider)){this.initialHost=this.provider;this.codexEntry=this.provider;this.provider='codex';if(this.initialHost.startsWith('wsl:'))localStorage.setItem('bridge-client','codex');}
  }
  usesDesktopCompactSidebar(){
    const compact=typeof BridgeLayout!=='undefined'&&typeof BridgeLayout.isCompactViewport==='function'?BridgeLayout.isCompactViewport():true;
    const native=typeof BridgeHost!=='undefined'&&typeof BridgeHost.hasNativeLayout==='function'?BridgeHost.hasNativeLayout():false;
    return !compact&&!native&&!window.BridgeCloudWeb;
  }
  desktopFooterVisible(){return !this.usesDesktopCompactSidebar()||this.preference('desktop-footer',undefined,false);}
  usesMobileCleanFooter(){
    const compact=typeof BridgeLayout!=='undefined'&&typeof BridgeLayout.isCompactViewport==='function'?BridgeLayout.isCompactViewport():true;
    const native=typeof BridgeHost!=='undefined'&&typeof BridgeHost.hasNativeLayout==='function'?BridgeHost.hasNativeLayout():false;
    return (compact||native)&&!window.BridgeCloudWeb;
  }
  mobileFunctionsVisible(){return !this.usesMobileCleanFooter()||this.preference('mobile-footer-actions',undefined,false);}
  paintSettingsActions(cleanMobile=this.usesMobileCleanFooter()){
    if(this.settingsAccounts)this.settingsAccounts.hidden=cleanMobile||!!this.accountsUnavailable;
    if(this.settingsClientsButton)this.settingsClientsButton.hidden=cleanMobile;
    if(this.settingsInlineAccount)this.settingsInlineAccount.hidden=!!this.accountsUnavailable;
    this.settingsNotifications.hidden=cleanMobile||BridgeHost.isLegacySharedRelay();
    if(this.settingsInlineNotify)this.settingsInlineNotify.hidden=BridgeHost.isLegacySharedRelay();
    if((cleanMobile||this.usesDesktopCompactSidebar?.())&&this.switchToggle)this.switchToggle.hidden=true;
    const count=[...this.settingsActions.children].filter(node=>!node.hidden).length;
    this.settingsActions.classList.toggle('three-actions',count===3);
    this.settingsActions.classList.toggle('two-actions',count===2);
  }
  bindSettingsShortcut(){
    if(typeof document==='undefined'||this.settingsShortcutBound)return;
    this.settingsShortcutBound=true;
    document.addEventListener('keydown',event=>{
      if(event.key===','&&(event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&!document.getElementById('app')?.hidden&&!document.querySelector('dialog[open]')){
        event.preventDefault();
        window.BridgeSettingsDialog?.open('appearance');
      }
    });
  }
  initSettingsDialog(settings,{preferences,oldShortcuts,switchPreferences,bottomShortcutRows,swipeRow,desktopFooterRow,mobileSwitchRow,mobileShortcutsRow}){
    if(!settings||typeof settings.querySelector!=='function'||settings.classList?.contains?.('settings-tabbed'))return;
    const themeEl=document.getElementById('appearance-theme');
    if(!themeEl)return;
    settings.classList.add('settings-tabbed');
    const head=settings.querySelector('.picker-head');
    head.classList.add('settings-head');
    const shell=document.createElement('div');shell.className='settings-shell';
    const nav=document.createElement('nav');nav.className='settings-nav';nav.setAttribute('role','tablist');nav.dataset.i18nAriaLabel='设置分类';nav.setAttribute('aria-label',BridgeI18n.t('设置分类'));
    const body=document.createElement('div');body.className='settings-body';
    const foot=document.createElement('div');foot.className='settings-foot';
    shell.append(nav,body);

    const makeIcon=(dPaths)=>{
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
      svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');
      svg.setAttribute('stroke-width','1.85');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');
      for(const [tag,attrs] of dPaths){const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));svg.append(n);}
      return svg;
    };
    const tabs=[
      ['appearance','外观',[['circle',{cx:13.5,cy:6.5,r:.5,fill:'currentColor'}],['circle',{cx:17.5,cy:10.5,r:.5,fill:'currentColor'}],['circle',{cx:8.5,cy:7.5,r:.5,fill:'currentColor'}],['circle',{cx:6.5,cy:12.5,r:.5,fill:'currentColor'}],['path',{d:'M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z'}]]],
      ['reading','阅读与列表',[['line',{x1:4,y1:6,x2:20,y2:6}],['line',{x1:4,y1:12,x2:20,y2:12}],['line',{x1:4,y1:18,x2:14,y2:18}]]],
      ['notifications','通知与账号',[['path',{d:'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9'}],['path',{d:'M13.73 21a2 2 0 0 1-3.46 0'}]]],
      ['system','连接与数据',[['rect',{x:3,y:4,width:18,height:12,rx:2}],['path',{d:'M8 20h8M12 16v4'}]]],
    ];
    const panes=new Map(),tabButtons=new Map();
    const selectTab=id=>{
      const chosen=panes.has(id)?id:'appearance';
      for(const [k,pane] of panes)pane.hidden=k!==chosen;
      for(const [k,btn] of tabButtons){
        const active=k===chosen;
        btn.setAttribute('aria-selected',String(active));
        btn.tabIndex=active?0:-1;
      }
      body.scrollTop=0;
      this.activeSettingsTab=chosen;
    };
    for(const [id,label,paths] of tabs){
      const btn=document.createElement('button');btn.type='button';btn.className='settings-tab';
      btn.setAttribute('role','tab');btn.dataset.settingsTab=id;btn.id='settings-tab-'+id;
      const span=document.createElement('span');span.dataset.i18n=label;span.textContent=BridgeI18n.t(label);
      btn.append(makeIcon(paths),span);
      btn.onclick=()=>selectTab(id);
      nav.append(btn);tabButtons.set(id,btn);
      const pane=document.createElement('section');pane.className='settings-pane';pane.setAttribute('role','tabpanel');
      pane.setAttribute('aria-labelledby',btn.id);pane.dataset.settingsPane=id;
      body.append(pane);panes.set(id,pane);
    }
    nav.addEventListener('keydown',event=>{
      const keys=tabs.map(t=>t[0]);
      const idx=keys.indexOf(this.activeSettingsTab||'appearance');
      if(['ArrowDown','ArrowRight','ArrowUp','ArrowLeft','Home','End'].includes(event.key)){
        event.preventDefault();
        let next=idx;
        if(event.key==='ArrowDown'||event.key==='ArrowRight')next=(idx+1)%keys.length;
        else if(event.key==='ArrowUp'||event.key==='ArrowLeft')next=(idx-1+keys.length)%keys.length;
        else if(event.key==='Home')next=0;
        else if(event.key==='End')next=keys.length-1;
        selectTab(keys[next]);tabButtons.get(keys[next])?.focus();
      }
    });

    const themeGrid=themeEl.closest('.appearance-grid');
    const accentSection=document.getElementById('appearance-accent')?.closest('fieldset');
    const fileSection=document.getElementById('appearance-file-thumbnails')?.closest('fieldset');
    const convSection=document.getElementById('appearance-reasoning')?.closest('fieldset');
    const resetDynSection=document.getElementById('appearance-reset-dynamic')?.closest('fieldset');
    const notifySection=document.getElementById('notification-requests')?.closest('fieldset');
    const footerActions=document.getElementById('appearance-reset')?.closest('.appearance-actions');
    const dataActions=document.getElementById('transfer-clear')?.closest('.appearance-actions');
    const bindingStatus=document.getElementById('mobile-binding-status');

    // Fine-tuning disclosure inside chat-list preferences
    if(preferences){
      const fineDetails=document.createElement('details');fineDetails.className='appearance-disclosure settings-fine-tuning';
      const fineSummary=document.createElement('summary');fineSummary.dataset.i18n='精细排版微调';fineSummary.textContent=BridgeI18n.t('精细排版微调');
      fineDetails.append(fineSummary);
      for(const id of ['appearance-list-font','appearance-list-session-gap','appearance-list-header-gap']){
        const input=document.getElementById(id),label=input?preferences.querySelector(`label[for="${id}"]`):null;
        if(label)fineDetails.append(label);
        if(input)fineDetails.append(input);
      }
      preferences.append(fineDetails);
    }

    // Populate Appearance tab
    const appPane=panes.get('appearance');
    if(themeGrid)appPane.append(themeGrid);
    if(accentSection)appPane.append(accentSection);
    if(fileSection)appPane.append(fileSection);

    // Populate Reading & List tab
    const readPane=panes.get('reading');
    if(convSection)readPane.append(convSection);
    if(preferences)readPane.append(preferences);

    // Populate Notifications & Accounts tab
    const notifyPane=panes.get('notifications');
    if(notifySection){
      const openNotify=document.createElement('button');openNotify.type='button';openNotify.className='plain settings-inline-link';
      openNotify.dataset.i18n='配置第三方通知通道…';openNotify.textContent=BridgeI18n.t('配置第三方通知通道…');
      openNotify.onclick=()=>{if(BridgeHost.isLegacySharedRelay())return;settings.close();this.notifications?.click();};
      this.settingsInlineNotify=openNotify;notifySection.append(openNotify);
      notifyPane.append(notifySection);
    }
    if(resetDynSection){
      const openAcc=document.createElement('button');openAcc.type='button';openAcc.className='plain settings-inline-link';
      openAcc.dataset.i18n='打开账号管理…';openAcc.textContent=BridgeI18n.t('打开账号管理…');
      openAcc.onclick=()=>{settings.close();this.account?.click();};
      this.settingsInlineAccount=openAcc;resetDynSection.append(openAcc);
      notifyPane.append(resetDynSection);
    }

    // Populate System / Connection & Data tab
    const sysPane=panes.get('system');
    const toolsSec=document.createElement('fieldset');toolsSec.className='appearance-section';
    const toolsLegend=document.createElement('legend');toolsLegend.dataset.i18n='管理与工具';toolsLegend.textContent=BridgeI18n.t('管理与工具');
    toolsSec.append(toolsLegend,this.settingsActions);
    sysPane.append(toolsSec);

    if(dataActions||bindingStatus){
      const dataSec=document.createElement('fieldset');dataSec.className='appearance-section';
      const dataLegend=document.createElement('legend');dataLegend.dataset.i18n='本机数据与账号';dataLegend.textContent=BridgeI18n.t('本机数据与账号');
      dataSec.append(dataLegend);
      if(dataActions)dataSec.append(dataActions);
      if(bindingStatus)dataSec.append(bindingStatus);
      sysPane.append(dataSec);
    }

    const footerDisclosure=document.createElement('details');footerDisclosure.className='appearance-disclosure settings-footer-disclosure';
    footerDisclosure.open=!this.usesDesktopCompactSidebar()||this.desktopFooterVisible();
    const footerSummary=document.createElement('summary');footerSummary.dataset.i18n='侧栏底栏与手势';footerSummary.textContent=BridgeI18n.t('侧栏底栏与手势');
    const footerSuboptions=document.createElement('div');footerSuboptions.className='settings-footer-suboptions';
    for(const r of bottomShortcutRows)footerSuboptions.append(r);
    footerSuboptions.hidden=!this.desktopFooterVisible();
    footerDisclosure.append(footerSummary,desktopFooterRow,mobileSwitchRow,switchPreferences,mobileShortcutsRow,footerSuboptions,swipeRow);
    this.footerDisclosure=footerDisclosure;this.footerSuboptions=footerSuboptions;
    const footerSec=document.createElement('fieldset');footerSec.className='appearance-section';footerSec.append(footerDisclosure);
    sysPane.append(footerSec);
    if(oldShortcuts)oldShortcuts.remove();

    if(footerActions)foot.append(footerActions);
    settings.append(head,shell,foot);

    // Keep late-injected conversation customization in Reading & List, and native/transfer panels in System.
    new MutationObserver(mutations=>{
      for(const m of mutations){
        for(const node of m.addedNodes){
          if(node.nodeType!==1||node===head||node===shell||node===foot)continue;
          if(node.hasAttribute?.('data-open-chat-customization')){
            node.classList.add('settings-inline-link');
            let wrap=readPane.querySelector('.settings-customize-entry');
            if(!wrap){wrap=document.createElement('div');wrap.className='settings-customize-entry';readPane.append(wrap);}
            wrap.replaceChildren(node);
          }else{
            sysPane.append(node);
          }
        }
      }
    }).observe(settings,{childList:true});

    selectTab('appearance');
    this.selectSettingsTab=selectTab;
    window.BridgeSettingsDialog={
      open:(tab='appearance')=>{
        selectTab(tab);
        if(!settings.open)settings.showModal();
        window.loadNotificationDefaults?.();
      },
      selectTab,
    };
  }
  openMoreMenu(anchor){
    const target=anchor||this.moreButton;
    if(!target)return;
    if(this.moreMenuState?.anchor===target){this.moreMenuState.close(false);return;}
    if(typeof activeFilterDropdown==='function'&&activeFilterDropdown)activeFilterDropdown(false);
    const menu=document.createElement('div');menu.className='list-more-menu';menu.setAttribute('role','menu');
    menu.setAttribute('aria-label',BridgeI18n.t('快捷菜单'));
    const tt=s=>BridgeI18n.t(s);
    const iconSvg=(paths)=>{
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
      svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');
      svg.setAttribute('stroke-width','1.85');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');
      for(const [tag,attrs] of paths){const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));svg.append(n);}
      return svg;
    };
    const isApple=typeof navigator!=='undefined'&&/Mac|iPhone|iPad|iPod/i.test(navigator.platform||'');
    const isNarrow=typeof innerWidth==='number'&&innerWidth<=720;
    const chatOpen=!!document.getElementById('app')?.classList?.contains?.('chat-open');
    const logoutBtn=document.getElementById('transfer-logout');

    const close=(restoreFocus=false)=>{
      if(this.moreMenuState?.menu!==menu)return;
      this.moreMenuState=null;
      target.setAttribute('aria-expanded','false');
      cleanup();menu.remove();
      if(activeFilterDropdown===close)activeFilterDropdown=null;
      if(restoreFocus)target.focus();
    };
    const addItem=({label,icon,shortcut,chevron,danger,onSelect})=>{
      const btn=document.createElement('button');btn.type='button';btn.className='lmm-item'+(danger?' lmm-item-danger':'');
      btn.setAttribute('role','menuitem');
      if(label==='账号管理')btn.dataset.menuAction='accounts';
      else if(label==='应用管理')btn.dataset.menuAction='clients';
      else if(label==='第三方通知')btn.dataset.menuAction='notifications';
      else if(label==='偏好设置…')btn.dataset.menuAction='preferences';
      else if(label==='隐藏底部切换栏'||label==='显示底部切换栏')btn.dataset.menuAction='toggle-switch-dock';
      btn.append(iconSvg(icon));
      const span=document.createElement('span');span.className='lmm-label';span.textContent=tt(label);btn.append(span);
      if(shortcut&&!isNarrow){const k=document.createElement('kbd');k.className='lmm-kbd';k.textContent=shortcut;btn.append(k);}
      else if(chevron){const c=iconSvg([['path',{d:'m9 6 6 6-6 6'}]]);c.classList.add('lmm-chevron');btn.append(c);}
      btn.onclick=event=>{event.preventDefault();event.stopPropagation();close(false);onSelect();};
      menu.append(btn);
    };
    const addDiv=()=>{const d=document.createElement('div');d.className='lmm-divider';d.setAttribute('role','separator');menu.append(d);};

    if(!this.accountsUnavailable){
      addItem({label:'账号管理',chevron:true,icon:[['path',{d:'M20 21a8 8 0 0 0-16 0'}],['circle',{cx:12,cy:8,r:4}]],onSelect:()=>this.account?.click()});
    }
    addItem({label:'应用管理',chevron:true,icon:[['rect',{x:3,y:3,width:7,height:7,rx:1.5}],['rect',{x:14,y:3,width:7,height:7,rx:1.5}],['rect',{x:3,y:14,width:7,height:7,rx:1.5}],['rect',{x:14,y:14,width:7,height:7,rx:1.5}]],onSelect:()=>this.openManager()});
    if(!BridgeHost.isLegacySharedRelay()){
      addItem({label:'第三方通知',chevron:true,icon:[['path',{d:'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9'}],['path',{d:'M13.73 21a2 2 0 0 1-3.46 0'}]],onSelect:()=>this.notifications?.click()});
    }
    addDiv();
    addItem({label:'偏好设置…',shortcut:isApple?'⌘,':'Ctrl+,',icon:[['circle',{cx:12,cy:12,r:3}],['path',{d:'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'}]],onSelect:()=>window.BridgeSettingsDialog?.open('appearance')});
    if(isNarrow&&this.switchAvailable){
      const dockCollapsed=this.preference('switch-collapsed',undefined,false);
      addItem({label:dockCollapsed?'显示底部切换栏':'隐藏底部切换栏',icon:[['rect',{x:3,y:15,width:18,height:6,rx:3}],['path',{d:'M7 7h10M9 11h6'}]],onSelect:()=>{this.preference('switch-collapsed',!dockCollapsed);this.paint();}});
    }
    if(chatOpen){
      addItem({label:'消息管理',icon:[['path',{d:'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'}]],onSelect:()=>document.getElementById('open-message-management')?.click()});
    }
    if(logoutBtn&&!logoutBtn.hidden){
      addDiv();
      addItem({label:'退出登录',danger:true,icon:[['path',{d:'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4'}],['polyline',{points:'16 17 21 12 16 7'}],['line',{x1:21,y1:12,x2:9,y2:12}]],onSelect:()=>logoutBtn.click()});
    }

    document.body.append(menu);
    target.setAttribute('aria-expanded','true');
    const position=()=>{
      const r=target.getBoundingClientRect(),mr=menu.getBoundingClientRect();
      const vw=typeof innerWidth==='number'?innerWidth:800,vh=typeof innerHeight==='number'?innerHeight:600;
      const w=mr.width||224,h=mr.height||220;
      const below=vh-r.bottom-12,above=r.top-12;
      const top=below>=h||below>=above?Math.min(Math.max(8,r.bottom+8),Math.max(8,vh-h-8)):Math.max(8,r.top-h-8);
      const left=Math.max(8,Math.min(r.right-w,vw-w-8));
      menu.style.top=Math.round(top)+'px';menu.style.left=Math.round(left)+'px';
    };
    position();
    const items=[...menu.querySelectorAll('.lmm-item')];
    const onPointerDown=event=>{if(!menu.contains(event.target)&&!target.contains(event.target))close(false);};
    const onKeyDown=event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close(true);return;}
      if(event.key==='Tab'){close(false);return;}
      const idx=items.indexOf(document.activeElement);
      if(event.key==='ArrowDown'){event.preventDefault();items[(idx+1)%items.length]?.focus();}
      else if(event.key==='ArrowUp'){event.preventDefault();items[(idx<=0?items.length:idx)-1]?.focus();}
      else if(event.key==='Home'){event.preventDefault();items[0]?.focus();}
      else if(event.key==='End'){event.preventDefault();items.at(-1)?.focus();}
    };
    const onResize=()=>position();
    const onScroll=event=>{if(event.target instanceof Node&&menu.contains(event.target))return;close(false);};
    document.addEventListener('pointerdown',onPointerDown,true);
    document.addEventListener('keydown',onKeyDown,true);
    window.addEventListener('resize',onResize);
    window.addEventListener('scroll',onScroll,true);
    const cleanup=()=>{
      document.removeEventListener('pointerdown',onPointerDown,true);
      document.removeEventListener('keydown',onKeyDown,true);
      window.removeEventListener('resize',onResize);
      window.removeEventListener('scroll',onScroll,true);
    };
    activeFilterDropdown=close;
    this.moreMenuState={menu,anchor:target,close};
    if(target.matches?.(':focus-visible'))items[0]?.focus?.();
  }
  preference(key,value,fallback=true){if(value!==undefined)localStorage.setItem('navigation:'+key,String(value));const saved=localStorage.getItem('navigation:'+key);return saved==null?fallback:saved!=='false';}
  bindListGestures(){
    this.swipeSnapshots=new Map();
    window.addEventListener('resize',()=>this.cancelListSwipe());
    document.addEventListener('visibilitychange',()=>this.cancelListSwipe());
    new MutationObserver(()=>{if(document.getElementById('app').hidden){this.cancelListSwipe();this.swipeSnapshots.clear();}}).observe(document.getElementById('app'),{attributes:true,attributeFilter:['hidden']});
    for(const list of [this.sidebar,this.view.list]){
      list.addEventListener('touchstart',event=>this.listTouch('start',event,list),{passive:true});
      list.addEventListener('touchmove',event=>this.listTouch('move',event,list),{passive:false});
      list.addEventListener('touchend',event=>this.listTouch('end',event,list),{passive:false});
      list.addEventListener('touchcancel',()=>this.cancelListSwipe(),{passive:true});
      list.addEventListener('click',event=>{if(Date.now()<(this.suppressListClickUntil||0)){event.preventDefault();event.stopImmediatePropagation();}},true);
    }
  }
  listTouch(phase,event,list){
    if(!this.preference('swipe-clients',undefined,true)||document.querySelector('dialog[open]')||this.clients.filter(c=>c.enabled).length<2){this.cancelListSwipe();return;}
    if(phase==='start'){
      const settling=this.swipePreview;
      if(settling?.commitTarget&&settling.provider===this.activeClient()&&this.clients.some(client=>client.id===settling.commitTarget&&client.enabled))this.choose(settling.commitTarget).catch(error=>this.notify(error.message));
      this.cancelListSwipe();const touch=event.touches[0],control=event.target.closest('input,select,textarea,button,a,[contenteditable="true"],summary');
      if(event.touches.length!==1||!touch||touch.clientX<28||touch.clientX>innerWidth-28||event.target.closest('.list-heading,.chat-list-toolbar,.client-navigation')||(control&&!control.closest('.session'))||window.getSelection()?.toString())return;
      this.listGesture={list,paintList:isCodexClient(this.provider)?this.sidebar:this.view.list,provider:this.activeClient(),id:touch.identifier,x:touch.clientX,y:touch.clientY,time:Date.now(),horizontal:false};return;
    }
    const gesture=this.listGesture;if(!gesture||gesture.list!==list)return;if(gesture.provider!==this.activeClient()){this.cancelListSwipe();return;}
    if(event.touches.length>(phase==='end'?0:1)){this.cancelListSwipe();return;}
    const touch=[...(phase==='end'?event.changedTouches:event.touches)].find(t=>t.identifier===gesture.id);if(!touch){this.cancelListSwipe();return;}
    const dx=touch.clientX-gesture.x,dy=touch.clientY-gesture.y;
    if(!gesture.horizontal){
      if(Math.abs(dy)>10&&Math.abs(dy)>=Math.abs(dx)/1.5){this.cancelListSwipe();return;}
      if(Math.abs(dx)>12&&Math.abs(dx)>Math.abs(dy)*1.5)gesture.horizontal=true;
    }
    if(gesture.horizontal&&event.cancelable)event.preventDefault();
    if(phase!=='end'){if(gesture.horizontal)this.dragListSwipe(gesture,dx);return;}this.listGesture=null;
    if(!gesture.horizontal)return;this.suppressListClickUntil=Date.now()+400;
    const enabled=this.clients.filter(c=>c.enabled),index=enabled.findIndex(c=>c.id===this.activeClient()),next=enabled[index+(dx<0?1:-1)];
    this.finishListSwipe(gesture,dx,Math.abs(dx)>=60?next?.id:null);
  }
  swipeRows(){return isCodexClient(this.provider)?document.getElementById('sessions'):this.view.rowsRoot;}
  copySwipeRows(source){
    const clone=source.cloneNode(true);clone.classList.add('client-swipe-rows');
    const gutter=source.offsetWidth-source.clientWidth;
    if(gutter>0)clone.style.paddingRight=(parseFloat(getComputedStyle(source).paddingRight)+gutter)+'px';
    // A preview is visual only: no duplicate IDs, focus targets or native actions.
    for(const node of [clone,...clone.querySelectorAll('*')]){
      for(const attr of [...node.attributes])if(['id','name','href','autofocus'].includes(attr.name)||attr.name.startsWith('on'))node.removeAttribute(attr.name);
    }
    return {clone,scroll:source.scrollTop};
  }
  rememberSwipeList(){
    const source=this.swipeRows();if(!source.getBoundingClientRect().width)return;
    this.swipeSnapshots.set(this.activeClient(),{...this.copySwipeRows(source),epoch:this.view.providerReadEpochs.get(this.provider),language:BridgeI18n.language()});
  }
  cancelListSwipe(){
    this.listGesture=null;const preview=this.swipePreview;if(!preview)return;
    this.swipePreview=null;for(const animation of preview.animations||[])animation.cancel();preview.root.remove();
  }
  dragListSwipe(gesture,dx){
    const enabled=this.clients.filter(c=>c.enabled),index=enabled.findIndex(c=>c.id===gesture.provider),next=enabled[index+(dx<0?1:-1)],direction=dx<0?1:-1;
    let preview=this.swipePreview;
    if(preview&&(preview.next!==next?.id||preview.direction!==direction)){this.cancelListSwipe();this.listGesture=gesture;preview=null;}
    if(!preview){
      const source=this.swipeRows(),rect=source.getBoundingClientRect(),listRect=(gesture.paintList||gesture.list).getBoundingClientRect();
      const root=document.createElement('div');root.className='client-swipe-preview';root.setAttribute('aria-hidden','true');root.inert=true;
      const bottomEdge=(!this.navigation||this.navigation.hidden)?listRect.bottom:this.navigation.getBoundingClientRect().top;
      Object.assign(root.style,{left:listRect.left+'px',top:rect.top+'px',width:listRect.width+'px',height:Math.max(0,bottomEdge-rect.top)+'px'});
      const current=document.createElement('div'),incoming=document.createElement('div');current.className=incoming.className='client-swipe-page';
      const currentRows=this.copySwipeRows(source);current.append(currentRows.clone);root.append(current,incoming);
      const title=document.createElement('div');title.className='client-swipe-caption';
      if(next){
        title.append(this.icon(next.id),document.createTextNode(next.name));incoming.append(title);
        const snapshot=this.swipeSnapshots.get(next.id),saved=snapshot?.language===BridgeI18n.language()&&(isCodexClient(next.id)||this.view.providerViews.has(next.id)&&snapshot?.epoch===this.view.providerReadEpochs.get(next.id))?snapshot:null;
        if(saved){const rows=saved.clone.cloneNode(true);incoming.append(rows);incoming._rows=rows;incoming._scroll=saved.scroll;}
        else{
          // Use only already-prefetched titles; previewing never starts a request.
          const rows=document.createElement('div');rows.className='sessions client-swipe-rows';
          const cached=isCodexClient(next.id)?null:this.view.providerViews.get(next.id);
          if(next.id===this.activeClient()&&isCodexClient(next.id)){const savedCodex=this.copySwipeRows(document.getElementById('sessions'));incoming._rows=savedCodex.clone;incoming._scroll=savedCodex.scroll;incoming.append(savedCodex.clone);}
          else{for(const row of (cached?.rows||[]).filter(row=>!row.archived).slice(0,30)){const item=document.createElement('div'),label=document.createElement('strong');item.className='session';label.textContent=row.title||BridgeI18n.t('新会话');item.append(label);rows.append(item);}incoming.append(rows);}
        }
      }
      document.body.append(root);currentRows.clone.scrollTop=currentRows.scroll;if(incoming._rows)incoming._rows.scrollTop=incoming._scroll;
      preview=this.swipePreview={root,current,incoming,next:next?.id,direction,width:listRect.width,provider:gesture.provider};
    }
    preview.offset=next?Math.max(-preview.width,Math.min(preview.width,dx)):Math.sign(dx)*Math.min(52,Math.abs(dx)*.22);
    preview.current.style.transform=`translate3d(${preview.offset}px,0,0)`;
    preview.incoming.style.transform=`translate3d(${preview.offset+preview.direction*preview.width}px,0,0)`;
  }
  async finishListSwipe(gesture,dx,next){
    this.dragListSwipe(gesture,dx);const preview=this.swipePreview,commit=next&&preview.next===next;
    preview.commitTarget=commit?next:null;
    const end=commit?-preview.direction*preview.width:0;
    try{
      if(!window.matchMedia('(prefers-reduced-motion: reduce)').matches){
        preview.animations=[preview.current,preview.incoming].map((node,i)=>node.animate([{transform:node.style.transform},{transform:`translate3d(${end+i*preview.direction*preview.width}px,0,0)`}],{duration:commit?210:180,easing:'cubic-bezier(.22,.7,.22,1)',fill:'forwards'}));
        await Promise.all(preview.animations.map(animation=>animation.finished));
      }
      if(this.swipePreview!==preview)return;
      if(commit&&this.activeClient()===gesture.provider&&this.clients.some(client=>client.id===next&&client.enabled)){window.BridgeHaptics?.trigger?.('selection');this.choose(next).catch(error=>this.notify(error.message));}
    }catch(error){if(error.name!=='AbortError')this.notify(error.message);}
    finally{if(this.swipePreview===preview)this.cancelListSwipe();}
  }
  activeClient(){return this.provider==='codex'&&this.codexEntry?.startsWith('codex:')?this.codexEntry:this.provider;}
  syncSwitchPreferences(){
    if(!this.switchPreferences)return;
    const signature=JSON.stringify(this.clients.map(({id,name})=>[id,name]));if(this.switchPreferencesSignature===signature)return;this.switchPreferencesSignature=signature;
    this.switchPreferences.querySelectorAll('[data-client-switch]').forEach(row=>row.remove());
    const anchor=this.switchPreferences.querySelector('p');
    for(const client of this.clients){const row=document.createElement('label'),box=document.createElement('input'),caption=document.createElement('span');row.className='display-option';row.dataset.clientSwitch=client.id;box.type='checkbox';box.id='appearance-switch-'+client.id;box.checked=this.preference('switch:'+client.id);box.onchange=()=>{this.preference('switch:'+client.id,box.checked);this.paint();};caption.textContent=client.name;row.append(caption,box);this.switchPreferences.insertBefore(row,anchor);}
  }
  visibleClients(){return this.clients.filter(client=>client.enabled&&this.preference('switch:'+client.id));}
  icon(id){const n=document.createElement('span');n.className='client-icon client-'+id;n.setAttribute('aria-hidden','true');const icons={codex:'/client-icons/codex.png',claude:'/client-icons/claude.png',deepseek:'/client-icons/deepseek.png',zcode:'/client-icons/zcode.png',antigravity:'/client-icons/antigravity.png'};const img=document.createElement('img');img.src=(globalThis.BridgeRelayBase||'')+(icons[ClientIdentity.family(id)]||'/client-icons/codex.png');img.alt='';img.loading='lazy';img.decoding='async';n.append(img);return n;}
  applyClients(data){
    if(data.instanceError&&data.instanceError!==this.instanceError)this.notify(data.instanceError);this.instanceError=data.instanceError||'';
    this.clientsKnown=true;
    this.clients=data.clients;this.wslSupported=data.wslSupported??this.wslSupported;this.gatewayRunning=data.gatewayRunning??this.gatewayRunning;
    this.wslDistributions=data.wslDistributions??this.wslDistributions;
    this.enabledClients=this.managementClients().filter(client=>client.enabled).map(client=>client.id);
    this.windowsSession=data.windowsSession??this.windowsSession;
    this.syncViewClients();
    this.syncSwitchPreferences();
    if(data.computer){this.computer.dataset.deviceName=data.computer;this.computerName.textContent=data.computer;document.dispatchEvent(new Event('bridge-computer'));}
    const enabled=this.clients.filter(c=>c.enabled);
    const active=this.activeClient(),id=enabled.some(c=>c.id===active)?active:enabled[0]?.id||null;
    if(this.pendingChatLink){this.paint();}
    else if(id!==active||this.view.provider!==(isCodexClient(id)?'codex':id||'codex'))this.choose(id,{activate:false,fromStatus:true}).catch(error=>this.notify(error.message));
    else{if(id&&this.view.previewOnly)this.view.confirmCachedList();this.paint();}
    this.onClientStates?.(this.clients);
    window.BridgeMobileDispatch?.refresh?.();
  }
  async refresh({silent=false}={}){
    if(this.loading||this.pending.size||this.choosing||document.hidden||document.getElementById('app').hidden)return;
    this.loading=true;const revision=this.revision;
    try{const data=await ClientLifecycle.request(signal=>this.request('/api/clients',undefined,signal),{timeout:this.statusTimeout??25000,uncertain:false,message:'客户端状态读取超时，请重试。'});if(revision===this.revision){this.statusPending=data.pending===true;if(data.refreshError)throw Error(data.refreshError);if(!this.statusPending){ClientLifecycle.reconcile(this.operationFailures,this.managementClients(data.clients));this.applyClients(data);}}}
    catch(error){if(!(silent&&this.clientsKnown))this.notify(error.message);return false;}finally{this.loading=false;this.paint();}
    if(this.clientsKnown&&this.pendingChatLink&&!document.getElementById('app').hidden){const {hash,openCodex}=this.pendingChatLink;this.pendingChatLink=null;try{await this.openChatLink(hash,openCodex);}catch(error){this.notify(error.message);}}
  }
  clear(){this.revision++;this.clients=[];this.clientsKnown=false;this.enabledClients=null;this.pendingChatLink=null;this.choosing=null;this.startingWsl=null;this.wslDistributions=[];this.pending.clear();this.operationFailures?.clear();this.swipeSnapshots.clear();}
  async startWsl(distribution){
    if(window.BridgeSharedRelay||!this.gatewayRunning||this.pending.size||this.choosing||this.hasUncertain()||
        !this.wslDistributions?.some(row=>row.distribution===distribution))return;
    this.choosing='start-wsl';this.startingWsl=distribution;const revision=++this.revision;this.paint();
    try{
      const value=await ClientLifecycle.request(signal=>this.request('/api/clients/wsl/start',{distribution},signal),{timeout:this.lifecycleTimeout??120000});
      if(revision!==this.revision)return;
      this.applyClients(value);
      if(value.errors?.length)this.notify(value.errors.map(row=>BridgeI18n.t(row.error)).join('\n'));
      else if(value.wslDistributions?.some(row=>row.distribution===distribution))this.notify(BridgeI18n.t('未发现可接入的 Codex 或 Claude Code 配置'));
    }catch(error){if(revision===this.revision)this.notify(BridgeI18n.t(error.message));}
    finally{if(revision===this.revision){this.startingWsl=null;this.choosing=null;this.revision++;this.paint();}}
  }
  async scanWsl(button){
    if(this.pending.size||this.choosing||this.hasUncertain())return;
    this.choosing='scan-wsl';const revision=++this.revision;button.disabled=true;this.paint();
    try{const value=await this.request('/api/clients',{action:'scan-wsl'});if(revision!==this.revision)return;this.applyClients(value);if(value.errors?.length)this.notify(value.errors.map(row=>row.distribution+'：'+row.error).join('\n'));}
    catch(error){if(revision===this.revision)this.notify(error.message);}
    finally{if(revision===this.revision){this.choosing=null;this.revision++;button.disabled=false;this.paint();}}
  }
  connection(client){return ClientLifecycle.connection({...client,pendingEnable:this.gatewayRunning!==false&&this.pending.has(client.id)&&client.enabled});}
  managementClients(clients=this.clients){return clients.flatMap(client=>client.id==='codex'&&client.entries?.length?client.entries.map(entry=>({...entry,id:entry.id==='desktop'?'codex':entry.id,parentId:'codex'})):client.id==='claude'&&client.entries?.length?[{...client,enabled:client.nativeEnabled??client.enabled,parentId:'claude'},...client.entries.map(entry=>({...entry,parentId:'claude'}))]:[client]);}
  withClientEnabled(id,enabled){return this.clients.map(client=>{if(client.id==='codex'&&client.entries?.length){const entries=client.entries.map(entry=>(entry.id==='desktop'?'codex':entry.id)===id?{...entry,enabled}:entry);return {...client,entries,desktopEnabled:entries.find(entry=>entry.id==='desktop')?.enabled,enabled:entries.some(entry=>entry.enabled)};}if(client.id==='claude'&&client.entries?.length){const entries=client.entries.map(entry=>entry.id===id?{...entry,enabled}:entry),nativeEnabled=client.id===id?enabled:client.nativeEnabled??client.enabled;return {...client,entries,nativeEnabled,enabled:nativeEnabled||entries.some(entry=>entry.enabled)};}return client.id===id?{...client,enabled}:client;});}
  hasUncertain(){return [...(this.operationFailures?.values()||[])].some(value=>value.uncertain);}
  syncViewClients(){this.view.setClientStates?.(this.clients.map(client=>({...client,operationFailure:this.operationFailures?.get(client.id),operationUncertain:this.hasUncertain(),pendingEnable:this.gatewayRunning!==false&&this.pending.has(client.id)&&client.enabled})),id=>this.toggle(id,true),id=>this.initialize(id),()=>this.refresh(),id=>this.reconnect(id));}
  retryOperation(id){const failure=this.operationFailures?.get(id);if(!failure||this.hasUncertain())return;return failure.action==='connect-wsl'?this.connectWsl(id):failure.action==='initialize'?this.initialize(id):failure.action==='restart'?this.restart(id):this.toggle(id,failure.action==='enable',{connectionMode:failure.connectionMode});}
  async choose(id,{activate=true,fromStatus=false,loadList=true}={}){
    if(/^wsl-claude:[0-9a-f]{32}$/.test(id))id='claude';
    if(!fromStatus)this.pendingChatLink=null;
    this.cancelListSwipe();
    const previousClient=this.activeClient(),host=isCodexEntry(id)?id:undefined;if(host)id='codex';
    const resetCodex=id==='codex'&&!host&&!!this.codexEntry;if(id==='codex')this.codexEntry=host||null;
    if(id)localStorage.setItem('bridge-client',host?.startsWith('codex:')?host:id);
    if(id===this.provider&&this.view.provider===(isCodexClient(id)?'codex':id||'codex')){
      if(host&&host!==previousClient||resetCodex){++this.revision;this.listReadDone=false;this.listVisit=(this.listVisit||0)+1;this.paint();await this.onApplicationChange?.(id,id,{activate,host:host||'local',loadList});}
      return;
    }
    ++this.revision;
    const restoreCodex=id==='codex'&&this.provider===null&&this.view.provider==='codex'&&!this.pending.has('codex');
    this.rememberSwipeList();
    const previous=this.provider;this.listReadDone=false;this.listVisit=(this.listVisit||0)+1;this.provider=id;
    const ready=this.view.choose(isCodexClient(id)?'codex':id||'codex',{loadList});if(restoreCodex)this.view.onSelect?.('codex');this.paint();
    await this.onApplicationChange?.(previous,id,{activate,loadList,...(id==='codex'?{host:host||'local'}:{})});await ready;
  }
  acknowledgeList(provider,value){
    if(provider?.startsWith('wsl:')||provider!==this.provider||document.hidden||document.getElementById('app').hidden||value.connected===false||value.complete===false||value.unavailableHosts?.length)return;
    const list=isCodexClient(provider)?this.sidebar:this.view.list;if(list?.getBoundingClientRect().width===0)return;
    const visit=this.listVisit;const read=value.notificationRead;if(!read||!Number.isSafeInteger(read.cursor))return;
    const client=this.activeClient();
    const body={provider,streamId:read.streamId,through:read.cursor,...(provider==='codex'?{entry:client}:{})};
    this.listBookmark={client,visit,body};
    if(this.listReadDone)return;
    this.listReadDone=true;
    this.request('/api/mobile/events/read',body).catch(()=>{if(this.provider===provider&&this.listVisit===visit)this.listReadDone=false;});
  }
  syncReadAction(){
    const rows=isCodexClient(this.provider)?document.getElementById('sessions'):this.view.rowsRoot;
    document.getElementById('mark-all-read').hidden=!this.provider||!rows.querySelector(
      '.session-indicator.completed,.session-indicator.ended,.session-indicator.unknown');
  }
  async markAllRead(){
    const client=this.activeClient(),provider=this.provider,visit=this.listVisit,bookmark=this.listBookmark;
    const current=()=>client===this.activeClient()&&visit===this.listVisit&&!document.hidden&&!document.getElementById('app').hidden;
    if(!client||!current())return;
    const count=this.readIndicators(client);
    if(window.OfflineChatReader?.enabled||window.OfflineChatReader?.cold){
      this.notify(count?'已清除本机未读标记':'暂无未读标记');return;
    }
    try{
      // A completion can repaint the dots without a complete list reload. For
      // an explicit click take a fresh cursor, without requesting event bodies.
      const {streamId,cursor}=await this.request('/api/mobile/events?after='+Number.MAX_SAFE_INTEGER);
      if(!current())return;
      const previous=bookmark?.client===client&&bookmark.visit===visit?bookmark.body:null;
      if(!streamId||typeof streamId!=='string'||!Number.isSafeInteger(cursor)||cursor<0||
         previous&&(streamId!==previous.streamId||cursor<previous.through))throw Error('Invalid inbox checkpoint');
      await this.request('/api/mobile/events/read',{provider,streamId,through:cursor,...(provider==='codex'?{entry:client}:{})});
      if(current())this.notify('当前客户端已全部标为已读');
    }catch{
      if(current()){
        this.listReadDone=false;
        this.notify('本机未读标记已清除，刷新列表可重试通知同步');
      }
    }
  }
  acknowledgeChat(host,threadId,read){
    if(document.hidden||document.getElementById('app').hidden||!read||read.host!==host||read.threadId!==threadId||
       typeof read.streamId!=='string'||!read.streamId||!Number.isSafeInteger(read.cursor)||read.cursor<0)return;
    const provider=isCodexClient(this.provider)?'codex':this.provider;
    if((host.startsWith('desktop:')?host.slice(8):'codex')!==provider)return;
    const key=JSON.stringify([provider,host,threadId,read.streamId,read.cursor]);
    if(this.chatReadDone===key||this.chatReadPending===key)return;
    this.chatReadPending=key;
    this.request('/api/mobile/events/read',{provider,streamId:read.streamId,through:read.cursor,host,threadId})
      .then(()=>{if(this.chatReadPending===key)this.chatReadDone=key;})
      .catch(()=>{}).finally(()=>{if(this.chatReadPending===key)this.chatReadPending=null;});
  }
  chatTarget(hash){
    try{
      const value=hash.replace(/^#/,''),at=value.indexOf('~'),id=decodeURIComponent(at<0?value:value.slice(0,at)),host=at<0?'local':decodeURIComponent(value.slice(at+1));
      if(!id||id.length>512||host.length>256||/[\x00-\x1f\x7f]/.test(id+host))return null;
      if(host.startsWith('desktop:')&&ClientIdentity.desktop(host.slice(8)))return {provider:host.slice(8),id,host};
      if(host.startsWith('desktop:')||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))return null;
      if(host.startsWith('wsl:')&&!isCodexClient(host))return null;
      return {provider:'codex',id,host};
    }catch{return null;}
  }
  async openChatLink(hash,openCodex){
    const target=this.chatTarget(hash);if(!target)return false;
    if(!this.clientsKnown&&!this.clients.length&&!Array.isArray(this.enabledClients)){this.pendingChatLink={hash,openCodex};this.statusPending=true;return true;}
    this.pendingChatLink=null;
    const entry=target.provider==='codex'?(isCodexEntry(target.host)?target.host:'codex'):target.provider;
    const enabled=this.clientsKnown||this.clients.length?this.managementClients().some(client=>client.id===entry&&client.enabled):this.enabledClients.includes(entry);
    if(!enabled){this.notify('尚未启用应用，请打开应用管理。');return true;}
    const ready=this.choose(isCodexEntry(target.host)?target.host:target.provider,{loadList:false}),generation=this.view.generation,revision=this.revision;await ready;
    if(this.provider!==target.provider||generation!==this.view.generation||revision!==this.revision)return true;
    if(this.view.previewOnly)this.view.confirmCachedList();
    if(isCodexClient(target.provider))await openCodex(target.id,target.host);else await this.view.open(target.id);
    return true;
  }
  async initialize(id){
    const client=this.managementClients().find(row=>row.id===id),state=client&&this.connection(client);if(this.gatewayRunning===false||this.pending.size||this.choosing||this.hasUncertain()||!state||!(state.canInitialize||state.canStartDesktop))return;
    this.choosing=id;++this.revision;this.paint();let confirmed=false;
    try{confirmed=await ClientLifecycle.chooseInitialize(client);}finally{this.choosing=null;this.paint();}
    if(confirmed&&id==='codex'){
      this.pending.add(id);this.operationFailures??=new Map();this.operationFailures.delete(id);++this.revision;this.paint();
      try{
        await ClientLifecycle.request(signal=>this.request('/api/clients',{
          provider:'codex',enabled:true,initializeDesktop:true,...ClientLifecycle.codexInitialization(confirmed)},signal),{timeout:this.lifecycleTimeout??45000});
        this.notify(confirmed==='force'?'正在强制结束并初始化 Codex 连接':'正在初始化 Codex 连接');
      }catch(error){this.operationFailures.set(id,ClientLifecycle.failure('initialize',error));this.notify(error.message);}
      finally{this.pending.delete(id);++this.revision;await this.refresh();}
      return;
    }
    if(confirmed)return this.toggle(id,true,{initialization:confirmed});
  }
  async restart(id){
    const client=this.managementClients().find(row=>row.id===id);
    if(this.gatewayRunning===false||this.pending.size||this.choosing||this.hasUncertain()||!client)return;
    this.choosing=id;++this.revision;this.paint();let confirmed=false;
    try{confirmed=await ClientLifecycle.chooseRestart(client);}finally{this.choosing=null;this.paint();}
    if(confirmed)return this.toggle(id,true,{restartDesktop:confirmed});
  }
  async selectConnectionMode(id,mode){
    const client=this.managementClients().find(row=>row.id===id);if(!client||this.pending.size||this.choosing||this.hasUncertain())return;
    this.choosing=id;++this.revision;this.paint();let accepted;
    try{accepted=await ClientLifecycle.confirmConnectionMode(client,mode);}finally{this.choosing=null;this.paint();}
    if(accepted){await this.toggle(id,true,{connectionMode:mode});this.notify('已选择连接方式');}
  }
  bindAccountManagement(panel,id){
    const render=()=>{
      const client=this.managementClients().find(row=>row.id===id);
      panel.setManagementAction(ClientLifecycle.connectionModes(client).length>1?{
        client,
        disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),
        select:mode=>this.selectConnectionMode(id,mode).catch(error=>this.notify(error.message))
      }:null);
    };
    this.accountManagementRenderers??=new Set();this.accountManagementRenderers.add(render);render();
    return ()=>this.accountManagementRenderers.delete(render);
  }
  async toggle(id,enabled,{initialization=false,connectionMode,restartDesktop=false}={}){
    const client=this.managementClients().find(row=>row.id===id);if(this.pending.size||this.choosing||this.hasUncertain()||!client||(enabled&&!(client.selectable??client.configured)))return;
    let quitDesktop=false;
    if(!enabled&&this.gatewayRunning!==false&&client.canQuitDesktop!==false){
      this.choosing=id;++this.revision;this.paint();
      try{quitDesktop=await ClientLifecycle.chooseDisable(client);}
      finally{this.choosing=null;this.paint();}
      if(quitDesktop===null)return;
    }
    const forceRestart=restartDesktop==='force';
    const intent={...ClientLifecycle.initializationFields(initialization),...(connectionMode?{connectionMode}:{}),...(restartDesktop?{restartDesktop:true}:{}),...(restartDesktop==='recovery'?{acknowledgeUnavailable:true}:{}),...(forceRestart?{forceDesktop:true,forceConfirmed:true}:{})};
    const acknowledgeUnavailable=quitDesktop==='recovery',forceDesktop=quitDesktop==='force';quitDesktop=quitDesktop===true||forceDesktop||acknowledgeUnavailable;
    const before=this.clients.map(c=>({...c})),previous=this.provider;
    this.operationFailures??=new Map();this.operationFailures.delete(id);let failed=false;
    this.pending.add(id);this.pendingQuitDesktop=quitDesktop;this.pendingForceDesktop=forceDesktop||forceRestart;this.pendingRestartDesktop=!!restartDesktop;++this.revision;
    if(!(id==='codex'&&client.quitConfirmationSupported===true&&quitDesktop&&!forceDesktop))this.applyClients({clients:this.withClientEnabled(id,enabled)});
    try{const data=await ClientLifecycle.toggleRequest(client,{provider:id,enabled,...(!enabled?{quitDesktop}:{}),...(forceDesktop?{forceDesktop:true,forceConfirmed:true}:{}),...(acknowledgeUnavailable?{acknowledgeUnavailable:true}:{}),...intent},(payload,signal)=>this.request('/api/clients',payload,signal),{timeout:this.lifecycleTimeout??45000});this.applyClients(data);if(enabled&&id==='codex'&&previous===null)this.view.onSelect?.('codex');}
    catch(error){failed=true;this.operationFailures.set(id,{...ClientLifecycle.failure(restartDesktop?'restart':initialization?'initialize':enabled?'enable':forceDesktop?'force':quitDesktop?'quit':'disable',error),connectionMode:intent.connectionMode});this.provider=previous;this.applyClients({clients:before});throw error;}
    finally{this.pending.delete(id);this.pendingQuitDesktop=false;this.pendingForceDesktop=false;this.pendingRestartDesktop=false;++this.revision;this.paint();if(failed)await this.refresh();}
  }
  async connectWsl(id){
    const client=this.managementClients().find(row=>row.id===id);
    if(window.BridgeSharedRelay||!client||this.pending.size||this.choosing||this.hasUncertain()||this.gatewayRunning===false||!this.connection(client).canConnectWsl)return;
    this.operationFailures??=new Map();this.operationFailures.delete(id);
    this.pending.add(id);this.connectingWsl=id;++this.revision;this.paint();
    try{await ClientLifecycle.connectWsl(client,(payload,signal)=>this.request('/api/wsl-accounts',payload,signal),{timeout:this.lifecycleTimeout??120000});}
    catch(error){this.operationFailures.set(id,ClientLifecycle.failure('connect-wsl',error));throw error;}
    finally{this.pending.delete(id);this.connectingWsl=null;++this.revision;this.paint();await this.refresh();}
  }
  async reconnect(id){
    const client=this.clients.find(row=>row.id===id);if(this.pending.size||this.hasUncertain()||ClientIdentity.family(id)!=='claude'||!this.connection(client||{}).canReconnect)return;
    this.pending.add(id);this.reconnecting=id;++this.revision;this.paint();
    try{const data=await this.request('/api/clients/claude/reconnect'+(ClientIdentity.entry(id)?'?entry='+encodeURIComponent(id):''),{});this.applyClients(data);const connected=data.clients.find(row=>row.id===id)?.connected;this.notify(connected?'Claude 已连接':'已发起重新连接');if(connected&&this.provider===id)await this.view.refresh();}
    finally{this.pending.delete(id);this.reconnecting=null;++this.revision;this.paint();}
  }
  paintChatList(){
    const collapsed=this.preference('chat-list-collapsed',undefined,false),label=BridgeI18n.t(collapsed?'展开聊天列表':'收起聊天列表');
    if(collapsed&&(this.sidebar.contains(document.activeElement)||this.view.list.contains(document.activeElement)))this.listToggle.focus();
    document.getElementById('app').classList.toggle('chat-list-collapsed',collapsed);
    updateNavigationLabel(this.listToggle,collapsed?'›':'‹');this.listToggle.title=label;this.listToggle.setAttribute('aria-label',label);this.listToggle.setAttribute('aria-expanded',String(!collapsed));
  }
  paint(){
    this.paintChatList();
    for(const render of this.accountManagementRenderers||[])render();
    if((this.listGesture||this.swipePreview)&&(!this.clients.some(c=>c.id===this.activeClient()&&c.enabled)||this.swipePreview&&this.swipePreview.provider!==this.activeClient()))this.cancelListSwipe();
    this.syncViewClients();
    const provider=this.provider,row=this.clients.find(c=>c.id===this.activeClient()),badgeName=row?.name||(provider?'Codex':BridgeI18n.t('应用'));if(this.badge.dataset.provider!==provider||this.badge.dataset.name!==badgeName){const name=document.createElement('span');name.className='client-badge-name';name.textContent=clientShortName(row?.id,badgeName);name.title=badgeName;this.clientPicker.setAttribute('aria-label',badgeName);this.badge.replaceChildren();if(provider)this.badge.append(this.icon(provider));this.badge.append(name);this.badge.dataset.provider=provider||'';this.badge.dataset.name=badgeName;}
    if(this.switcher.clientWidth&&!this.restoringSwitch)this.switchPosition=this.switcher.scrollLeft;
    const viewVisible=Boolean(provider&&!isCodexClient(provider)&&this.view?.container&&!this.view.container.hidden);
    const target=viewVisible?this.view.list:this.sidebar,navigationMoved=this.navigation.parentElement!==target;let switchChanged=navigationMoved;if(this.heading.parentElement!==target)target.prepend(this.heading);if(navigationMoved)target.append(this.navigation);
    this.accountsUnavailable=!provider||row?.capabilities?.accounts===false||(isCodexClient(provider)&&BridgeHost.isLegacySharedRelay());
    this.account.classList.toggle('navigation-hidden',this.accountsUnavailable);this.notifications.classList.toggle('navigation-hidden',!provider||row?.capabilities?.notifications===false);this.manage.hidden=!this.preference('clients');
    const compactDesktop=this.usesDesktopCompactSidebar(),showFooter=this.desktopFooterVisible();
    const cleanMobile=this.usesMobileCleanFooter(),showMobileFuncs=this.mobileFunctionsVisible();
    const enabled=this.clients.filter(c=>c.enabled),visible=this.visibleClients();
    const collapsed=this.preference('switch-collapsed',undefined,false),switchWasHidden=this.switchDock.hidden,switchAvailable=showFooter&&enabled.length>=2&&visible.length>0;
    this.switchAvailable=switchAvailable;
    this.switchToggle.hidden=!switchAvailable;this.paintSettingsActions(cleanMobile);
    this.switchDock.hidden=!switchAvailable||collapsed;
    this.footer.hidden=!showFooter||!showMobileFuncs;
    if(this.navigation)this.navigation.hidden=!showFooter||(this.footer.hidden&&this.switchDock.hidden);
    this.navigation.classList.toggle('switch-dock-hidden',this.switchDock.hidden);
    this.navigation.classList.toggle('functions-hidden',this.footer.hidden);
    if(this.desktopFooterRow)this.desktopFooterRow.hidden=!compactDesktop;
    if(this.desktopFooterBox)this.desktopFooterBox.checked=this.preference('desktop-footer',undefined,false);
    if(this.mobileSwitchRow)this.mobileSwitchRow.hidden=!cleanMobile||!switchAvailable;
    if(this.mobileSwitchBox)this.mobileSwitchBox.checked=!collapsed;
    if(this.mobileShortcutsRow)this.mobileShortcutsRow.hidden=!cleanMobile;
    if(this.mobileShortcutsBox)this.mobileShortcutsBox.checked=this.preference('mobile-footer-actions',undefined,false);
    if(this.footerSuboptions)this.footerSuboptions.hidden=compactDesktop?!showFooter:!showMobileFuncs;
    if(this.switchPreferences)this.switchPreferences.hidden=!switchAvailable||collapsed;
    if(this.footerDisclosure&&compactDesktop&&showFooter)this.footerDisclosure.open=true;
    const dockState=this.navigation?.hidden?'none':(!this.footer.hidden&&!this.switchDock.hidden)?'both':!this.switchDock.hidden?'pill':!this.footer.hidden?'functions':'none';
    if(document.documentElement?.dataset)document.documentElement.dataset.mobileDock=dockState;
    const alerts=BridgeI18n.language()==='en'?'Push alerts':'第三方通知';
    updateNavigationLabel(this.account,BridgeI18n.t('账号管理'));this.account.removeAttribute('data-i18n');
    updateNavigationLabel(this.notifications,alerts);this.notifications.removeAttribute('data-i18n');this.notifications.setAttribute('aria-label',BridgeI18n.t('第三方通知'));
    updateNavigationLabel(this.home,BridgeI18n.language()==='en'?'Computers':'返回电脑列表');
    if(this.settingsAccounts){this.settingsAccounts.textContent=BridgeI18n.t('账号管理');this.settingsAccounts.setAttribute('aria-label',BridgeI18n.t('账号管理'));}
    updateNavigationLabel(this.switchToggle,BridgeI18n.t(collapsed?'显示底部 APP 图标':'隐藏底部 APP 图标'));this.switchToggle.setAttribute('aria-expanded',String(!collapsed));this.switchToggle.setAttribute('aria-label',BridgeI18n.t(collapsed?'展开应用图标':'收起应用图标'));this.switchToggle.title=this.switchToggle.getAttribute('aria-label');updateNavigationLabel(this.settingsNotifications,alerts);
    const hostText=this.computerName?.textContent?.trim();
    this.clientPicker.title=hostText?[badgeName,hostText].join(' · '):badgeName;
    this.clientPicker.disabled=enabled.length<2&&!window.BridgeMobileChannels;switchChanged ||= switchWasHidden!==this.switchDock.hidden;
    for(const [id,node] of this.switchNodes)if(!visible.some(client=>client.id===id)){node.remove();this.switchNodes.delete(id);switchChanged=true;}
    visible.forEach((client,index)=>{let button=this.switchNodes.get(client.id);if(!button){button=document.createElement('button');button.type='button';button.dataset.clientId=client.id;button.onclick=()=>this.choose(client.id).catch(e=>this.notify(e.message));this.switchNodes.set(client.id,button);}if(button.dataset.name!==client.name){button.replaceChildren(this.icon(client.id),document.createTextNode(client.name));button.dataset.name=client.name;
      const short=clientShortName(client.id,client.name);
      if(short!==client.name){button.dataset.shortName=short;button.title=client.name;button.setAttribute('aria-label',client.name);}
      else{delete button.dataset.shortName;button.removeAttribute('title');button.removeAttribute('aria-label');}
      switchChanged=true;}button.classList.toggle('selected',client.id===this.activeClient());button.setAttribute('aria-pressed',String(client.id===this.activeClient()));if(this.switcher.children[index]!==button){this.switcher.insertBefore(button,this.switcher.children[index]||null);switchChanged=true;}});
    if(switchChanged)this.restoreSwitchPosition();else this.paintSwitchOverflow();this.paintClientPicker();
    document.getElementById('desktop-backend').hidden=true;
    this.syncReadAction();
    document.getElementById('new-chat').disabled=!provider||row?.capabilities?.create===false||this.view.previewOnly===true;document.getElementById('new-chat').hidden=false;
    this.sidebar.classList.toggle('no-client',!provider);document.getElementById('app').classList.toggle('no-enabled-client',!provider);
    let empty=this.sidebar.querySelector('.no-client-message');if(!empty){empty=document.createElement('p');empty.className='no-client-message muted';empty.dataset.i18n='尚未启用应用，请打开应用管理。';this.heading.after(empty);}empty.textContent=BridgeI18n.t(empty.dataset.i18n||'尚未启用应用，请打开应用管理。');empty.hidden=!!provider;this.renderManager();
  }
  fitSwitchLabels(){
    for(const button of this.switchNodes.values()){
      const {name,shortName}=button.dataset;
      if(!shortName||!button.clientWidth)continue;
      const probe=document.createElement('span');probe.className='client-name-measure';
      probe.textContent=name;button.append(probe);
      const style=getComputedStyle(button);
      const available=button.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
      const label=probe.getBoundingClientRect().width<=available?name:shortName;
      probe.remove();
      if(button.lastChild.textContent!==label)button.lastChild.textContent=label;
    }
  }
  restoreSwitchPosition(){
    this.restoringSwitch=true;cancelAnimationFrame(this.switchFrame);
    this.fitSwitchLabels();
    this.switchFrame=requestAnimationFrame(()=>{if(this.switcher.clientWidth){this.switcher.scrollLeft=this.switchPosition;this.switchPosition=this.switcher.scrollLeft;}this.paintSwitchOverflow();this.restoringSwitch=false;});
  }
  paintSwitchOverflow(){
    const width=this.switcher.clientWidth,left=this.switcher.scrollLeft;
    this.switchDock.querySelector('.previous').hidden=!width||left<=1;
    this.switchDock.querySelector('.next').hidden=!width||left+width>=this.switcher.scrollWidth-1;
  }
  openClientPicker(){
    if((this.clients.filter(client=>client.enabled).length<2&&!window.BridgeMobileChannels)||this.pickerDialog?.open)return;
    const dialog=this.view.dialog('切换应用');dialog.classList.add('client-picker-dialog');this.pickerDialog=dialog;
    const hostText=this.computerName?.textContent?.trim();
    if(hostText){
      const hostInfo=document.createElement('p');hostInfo.className='client-picker-host';hostInfo.title=this.computer?.title||hostText;
      const dot=document.createElement('span');dot.className='client-picker-host-dot';dot.setAttribute('aria-hidden','true');
      const lbl=document.createElement('span');lbl.textContent=BridgeI18n.t('当前连接电脑')+' · '+hostText;
      hostInfo.append(dot,lbl);dialog.append(hostInfo);
    }
    this.pickerRows=document.createElement('div');this.pickerRows.className='client-picker-options';dialog.append(this.pickerRows);this.clientPicker.setAttribute('aria-expanded','true');
    dialog.addEventListener('close',()=>{this.clientPicker.setAttribute('aria-expanded','false');this.pickerDialog=null;this.pickerRows=null;this.clientPicker.focus();},{once:true});dialog.showModal();this.paintClientPicker();window.BridgeMobileChannels?.mount(dialog);
  }
  paintClientPicker(){
    if(!this.pickerDialog?.open)return;
    const clients=this.clients.filter(row=>row.enabled);
    const signature=JSON.stringify([this.activeClient(),clients.map(({id,name})=>[id,name])]);
    if(this.pickerRows.dataset.signature===signature)return;
    this.pickerRows.dataset.signature=signature;this.pickerRows.replaceChildren();
    for(const client of clients){const button=document.createElement('button'),name=document.createElement('span'),check=document.createElement('span');button.type='button';button.dataset.clientId=client.id;name.textContent=client.name;check.textContent=client.id===this.activeClient()?'✓':'';check.setAttribute('aria-hidden','true');button.setAttribute('aria-pressed',String(client.id===this.activeClient()));button.append(this.icon(client.id),name,check);button.onclick=()=>{this.pickerDialog.close();this.choose(client.id).catch(error=>this.notify(error.message));};this.pickerRows.append(button);}
  }
  managementState(client){
    if(this.operationFailures?.get(client.id)?.uncertain)return '结果待确认';
    if(this.pending.has(client.id))return this.gatewayRunning===false?'正在保存…':this.pendingRestartDesktop?(this.pendingForceDesktop?'正在强制重启应用…':'正在重启应用…'):client.enabled?'开启中…':this.pendingForceDesktop?'正在后台强制结束…':this.pendingQuitDesktop?'正在退出应用…':'正在停用接入…';
    if(this.gatewayRunning===false)return client.enabled?'已选择，下次启动生效':'未选择，下次启动生效';
    return client.enabled?'已启用':'未启用';
  }
  runtimeState(client){
    return this.connection(client).label;
  }
  renderManager(){
    const manager=this.manager;if(!manager?.dialog.open)return;
    this.renderNetworkAdaptation();
    const {list,note}=manager,clients=this.managementClients();
    const structureKey=JSON.stringify(clients.map(client=>[client.id,client.parentId||'',!!client.description,ClientLifecycle.connectionModes(client).length>1]));
    if(!manager.rows||manager.listNode!==list||manager.structureKey!==structureKey){
      const groups=new Map(),top=[],rows=new Map();
      for(const client of clients){
        let parent=null;
        if(client.parentId){
          if(!groups.has(client.parentId)){
            const group=document.createElement('section'),title=document.createElement('h3'),heading=client.parentId==='codex'?'Codex':'Claude';
            group.className='client-management-group';group.setAttribute('aria-label',heading);title.textContent=heading;group.append(title);top.push(group);groups.set(client.parentId,group);
          }
          parent=groups.get(client.parentId);
        }
        const row=document.createElement('div');row.className='client-management-row';row.dataset.clientId=client.id;
        const text=document.createElement('span'),name=document.createElement('strong'),description=client.description?document.createElement('small'):null,status=document.createElement('small'),reason=document.createElement('small'),control=document.createElement('span'),label=document.createElement('span'),toggle=document.createElement('button'),actions=document.createElement('span');
        status.setAttribute('role','status');reason.className='client-management-reason';text.append(name);if(description)text.append(description);text.append(status);
        let methodsControl=null,methods=null;
        if(ClientLifecycle.connectionModes(client).length>1){methods=document.createElement('div');methods.className='client-management-methods';methodsControl=ClientLifecycle.mountConnectionModes(methods);}
        control.className='client-management-control';label.className='client-toggle-status';label.setAttribute('role','status');
        actions.className='client-management-actions';
        toggle.type='button';toggle.className='client-management-switch';toggle.setAttribute('role','switch');toggle.append(document.createElement('span'));
        control.append(toggle,label);row.append(this.icon(client.id),text,reason);if(methods)row.append(methods);row.append(actions,control);
        if(parent)parent.append(row);else top.push(row);
        const entry={row,name,description,status,reason,control,actions,toggle,label,methodsControl,actionEntries:[],client};
        toggle.onclick=()=>this.toggle(entry.client.id,!entry.client.enabled).catch(error=>this.notify(error.message));
        rows.set(client.id,entry);
      }
      list.replaceChildren(...top);
      manager.rows=rows;manager.topNodes=top;manager.listNode=list;manager.structureKey=structureKey;manager.wslSignature=null;
    }
    for(const client of clients){
      const entry=manager.rows.get(client.id);if(!entry)continue;
      entry.client=client;
      const {name,description,status,reason,actions,toggle,label,methodsControl}=entry;
      const state=this.connection(client),failure=this.operationFailures?.get(client.id),message=failure?ClientLifecycle.failureMessage(failure):state.reason;
      const nextName=client.parentId==='codex'&&client.id==='codex'?'APP / CLI':client.name;
      if(name.textContent!==nextName)name.textContent=nextName;
      if(description){const descText=BridgeI18n.t(client.description);if(description.textContent!==descText)description.textContent=descText;}
      const statusText=BridgeI18n.t(state.label)+(state.modeLabel?' / '+BridgeI18n.t(state.modeLabel):'');
      if(status.textContent!==statusText)status.textContent=statusText;
      status.setAttribute('aria-busy',String(state.waiting));
      status.classList.toggle('client-connection-waiting',state.waiting);
      status.classList.toggle('client-ready',state.ready&&!failure);
      status.dataset.status=state.ready?'ready':state.error?'error':state.waiting?'waiting':client.running?'running':'idle';
      const reasonText=BridgeI18n.t(message);
      if(reason.textContent!==reasonText)reason.textContent=reasonText;
      reason.hidden=!message||reasonText===statusText;
      const labelText=BridgeI18n.t(this.managementState(client));
      if(label.textContent!==labelText)label.textContent=labelText;
      toggle.setAttribute('aria-checked',String(client.enabled));
      toggle.setAttribute('aria-label',BridgeI18n.t('启用')+' '+client.name);
      toggle.setAttribute('aria-busy',String(this.pending.has(client.id)));
      toggle.disabled=(!client.enabled&&!(client.selectable??client.configured))||this.pending.size>0||!!this.choosing||this.hasUncertain();
      label.hidden=!toggle.disabled&&this.gatewayRunning!==false;
      methodsControl?.update(client,{disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),select:mode=>this.selectConnectionMode(client.id,mode).catch(error=>this.notify(error.message))});
      const actionSpecs=[];
      if(!window.BridgeSharedRelay&&!failure&&(state.canConnectWsl||this.connectingWsl===client.id)&&this.gatewayRunning!==false){
        actionSpecs.push({key:'wsl',className:'client-action-primary',text:BridgeI18n.t(this.connectingWsl===client.id?'正在连接，请稍候…':'启动并连接 WSL'),disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),onClick:()=>this.connectWsl(client.id).catch(error=>this.notify(error.message))});
      }
      const family=ClientIdentity.family(client.id),restartable=['codex','deepseek','claude'].includes(family)&&!['wsl-cli','wsl-claude-cli'].includes(client.kind)&&client.bindingMode!=='manual'&&client.canQuitDesktop!==false&&this.gatewayRunning!==false&&client.installed!==false&&client.running===true&&(client.enabled||(client.selectable??client.configured))&&!state.waiting&&!failure&&!state.canInitialize&&!state.canStartDesktop&&(family!=='deepseek'||state.ready||client.canForceQuit===true);
      if(restartable){
        const reconnectRestart=!state.ready||client.desktopRestartRecommended===true;
        actionSpecs.push({key:'restart',className:reconnectRestart?'client-action-primary':'client-action-secondary',text:BridgeI18n.t(reconnectRestart?'重启并接入':'重启 App'),disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),onClick:()=>this.restart(client.id).catch(error=>this.notify(error.message))});
      }
      if(!client.enabled&&client.running&&client.canQuitDesktop!==false&&this.gatewayRunning!==false){
        actionSpecs.push({key:'quit',className:'client-action-danger',text:BridgeI18n.t('关闭电脑 App…'),disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),onClick:()=>this.toggle(client.id,false).catch(error=>this.notify(error.message))});
      }
      if(failure){
        actionSpecs.push({key:'failure',className:'client-action-primary',text:BridgeI18n.t(failure.uncertain?'刷新状态':ClientLifecycle.retryLabel(failure.action)),disabled:this.pending.size>0||!!this.choosing||!!this.loading||(!failure.uncertain&&this.hasUncertain()),onClick:()=>Promise.resolve(failure.uncertain?this.refresh():this.retryOperation(client.id)).catch(error=>this.notify(error.message))});
      }
      if(!failure&&state.retryable&&this.gatewayRunning!==false){
        actionSpecs.push({key:'retry',className:'client-action-primary',text:BridgeI18n.t('重试连接'),disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),onClick:()=>this.toggle(client.id,true).catch(error=>this.notify(error.message))});
      }
      if(!failure&&state.canReconnect&&this.gatewayRunning!==false){
        actionSpecs.push({key:'reconnect',className:'client-action-primary',text:BridgeI18n.t('重新连接'),disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),onClick:()=>this.reconnect(client.id).catch(error=>this.notify(error.message))});
      }
      if(!failure&&state.canInitialize&&this.gatewayRunning!==false){
        actionSpecs.push({key:'initialize',className:'client-action-primary',text:BridgeI18n.t(state.initializeLabel),disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),onClick:()=>this.initialize(client.id).catch(error=>this.notify(error.message))});
      }
      if(!failure&&state.canStartDesktop&&this.gatewayRunning!==false){
        actionSpecs.push({key:'start',className:'client-action-primary',text:BridgeI18n.t('启动 Desktop'),disabled:this.pending.size>0||!!this.choosing||this.hasUncertain(),onClick:()=>this.initialize(client.id).catch(error=>this.notify(error.message))});
      }
      const sameActions=entry.actionEntries.length===actionSpecs.length&&entry.actionEntries.every((item,idx)=>item.key===actionSpecs[idx].key);
      if(sameActions){
        entry.actionEntries.forEach((item,idx)=>{const spec=actionSpecs[idx],button=item.button;if(button.className!==spec.className)button.className=spec.className;if(button.textContent!==spec.text)button.textContent=spec.text;button.disabled=!!spec.disabled;button.onclick=spec.onClick;});
      }else{
        entry.actionEntries=actionSpecs.map(spec=>{const button=document.createElement('button');button.type='button';button.className=spec.className;button.textContent=spec.text;button.disabled=!!spec.disabled;button.onclick=spec.onClick;return {key:spec.key,button};});
        actions.replaceChildren(...entry.actionEntries.map(item=>item.button));
      }
    }
    const wslItems=ClientLifecycle.wslDiscovery(this.wslDistributions,{starting:this.startingWsl,running:this.gatewayRunning,
      relay:window.BridgeSharedRelay,blocked:this.pending.size>0||!!this.choosing||this.hasUncertain()});
    const wslSignature=JSON.stringify([BridgeI18n.language?.()||'zh',wslItems]);
    if(manager.wslSignature!==wslSignature){
      manager.wslSignature=wslSignature;
      const wslNodes=wslItems.map(item=>{
        const row=document.createElement('div'),text=document.createElement('span'),status=document.createElement('small'),button=document.createElement('button');
        row.className='client-management-row wsl-distribution';text.textContent=item.distribution;
        status.textContent=BridgeI18n.t(item.label);text.append(status);button.type='button';button.textContent=BridgeI18n.t(item.action);
        button.disabled=item.disabled;button.setAttribute('aria-label',button.textContent+' '+item.distribution);
        button.onclick=()=>this.startWsl(item.distribution);row.append(text,button);return row;
      });
      list.replaceChildren(...(manager.topNodes||[]),...wslNodes);
    }
    if(note.parentElement&&this.gatewayRunning===false)note.parentElement.open=true;
    const nextNote=BridgeI18n.t(this.gatewayRunning===false?'网关未启动，开关仅保存下次启动时的选择，不会打开或退出应用。':'安装和登录请在电脑端完成。关闭接入可保留或退出电脑 App。macOS Claude 默认后台启动并尝试恢复已有连接；“初始化连接”经确认后使用电脑前台。Windows 优先尝试后台初始化。')+' '+BridgeI18n.t(ClientLifecycle.sessionNotice(this.windowsSession));
    if(note.textContent!==nextNote)note.textContent=nextNote;
  }
  openManager(){
    if(this.manager?.dialog.open)return;
    const dialog=this.view.dialog('应用管理'),list=document.createElement('div'),note=document.createElement('p');
    dialog.classList?.add?.('client-manager','client-management-dialog');list.className='client-management-list';note.className='muted';
    const help=document.createElement('details'),summary=document.createElement('summary');
    help.className='client-management-help';summary.textContent=BridgeI18n.t('查看详情');help.append(summary,note);
    if(this.wslSupported){const scan=document.createElement('button');scan.type='button';scan.className='client-management-scan';scan.textContent=BridgeI18n.t('扫描 WSL 应用');scan.onclick=()=>this.scanWsl(scan);dialog.append(scan);}
    const title=dialog.querySelector('.picker-head h2');title.classList.add('dialog-content-start');title.tabIndex=-1;title.autofocus=true;dialog.append(list,help);this.manager={dialog,list,note};
    this.createNetworkAdaptation();
    dialog.addEventListener('close',()=>{if(this.manager?.dialog===dialog)this.manager=null;});dialog.showModal();this.renderManager();this.refresh();this.readNetworkAdaptation();
  }

  createNetworkAdaptation(){
    if(window.BridgeSharedRelay)return;
    const section=document.createElement('section'),heading=document.createElement('div'),title=document.createElement('h3'),refresh=document.createElement('button'),label=document.createElement('label'),caption=document.createElement('span'),box=document.createElement('input'),hint=document.createElement('p'),status=document.createElement('p');
    section.className='gateway-network-settings';heading.className='gateway-network-heading';title.dataset.i18n='网关连接';title.textContent=BridgeI18n.t('网关连接');
    refresh.type='button';refresh.className='plain';refresh.dataset.i18n='刷新状态';refresh.textContent=BridgeI18n.t('刷新状态');refresh.onclick=()=>this.readNetworkAdaptation();heading.append(title,refresh);
    label.className='display-option';caption.dataset.i18n='网络变化自动恢复';caption.textContent=BridgeI18n.t('网络变化自动恢复');box.type='checkbox';box.disabled=true;box.setAttribute('aria-describedby','network-adaptation-help');label.append(caption,box);
    hint.id='network-adaptation-help';hint.className='muted';hint.dataset.i18n='默认关闭。开启后检测网络变化，更新所选网卡的 IP 入口，并恢复失效的临时 HTTPS 连接。开关即时保存，无需重启网关。';hint.textContent=BridgeI18n.t(hint.dataset.i18n);status.className='muted';status.setAttribute('role','status');
    box.onchange=()=>this.setNetworkAdaptation(box.checked);
    section.append(heading,label,hint,status);this.manager.dialog.append(section);this.manager.networkAdaptation={section,box,status,refresh};
  }
  renderNetworkAdaptation(){
    const panel=this.manager?.networkAdaptation;if(!panel)return;
    const state=this.networkAdaptationState,known=typeof state?.enabled==='boolean',busy=!!this.networkAdaptationBusy;
    panel.section.hidden=!!window.BridgeSharedRelay;
    panel.box.checked=state?.enabled===true;panel.box.disabled=busy||!known||state?.canEdit===false;
    panel.box.setAttribute('aria-busy',String(busy));panel.refresh.disabled=busy;
    panel.status.textContent=BridgeI18n.t(busy?(this.networkAdaptationBusy==='write'?'正在保存…':'正在读取网络恢复设置…'):this.networkAdaptationError||(state?.canEdit===false?'免密访问下不能远程修改此设置，请在网关 App 中调整。':known?(state.enabled?'已启用':'未启用'):'正在读取网络恢复设置…'));
  }
  async readNetworkAdaptation(){
    if(window.BridgeSharedRelay||this.networkAdaptationBusy)return;
    this.networkAdaptationBusy='read';this.networkAdaptationError='';this.renderNetworkAdaptation();
    try{this.networkAdaptationState=await this.networkAdaptationRequest();}
    catch(error){this.networkAdaptationState=null;this.networkAdaptationError=error.status===404?'请更新网关以使用网络变化自动恢复。':'网络恢复设置读取失败，请刷新状态。';}
    finally{this.networkAdaptationBusy=false;this.renderNetworkAdaptation();}
  }
  networkAdaptationRequest(body){
    return ClientLifecycle.request(signal=>this.request('/api/network-adaptation',body,signal),{timeout:10000,uncertain:body!==undefined,message:'网络恢复设置尚未确认，请刷新状态后重试。'}).then(state=>{if(typeof state?.enabled!=='boolean')throw Error('网络恢复设置读取失败，请刷新状态。');return state;});
  }
  async setNetworkAdaptation(enabled){
    if(window.BridgeSharedRelay||this.networkAdaptationBusy||typeof this.networkAdaptationState?.enabled!=='boolean'||this.networkAdaptationState.canEdit===false)return;
    this.networkAdaptationBusy='write';this.networkAdaptationError='';this.renderNetworkAdaptation();
    try{this.networkAdaptationState=await this.networkAdaptationRequest({enabled});}
    catch(error){
      this.networkAdaptationError=error.status>=400&&error.status<500?error.message:'网络恢复设置尚未确认，请刷新状态后重试。';
      // A lost response is not permission to replay a state-changing request.
      try{this.networkAdaptationState=await this.networkAdaptationRequest();if(this.networkAdaptationState.enabled===enabled)this.networkAdaptationError='';}
      catch{this.networkAdaptationState=null;}
    }finally{this.networkAdaptationBusy=false;this.renderNetworkAdaptation();}
  }
}
