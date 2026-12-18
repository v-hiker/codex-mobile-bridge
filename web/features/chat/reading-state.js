'use strict';

// Reading feedback belongs to the viewport, not to the paginated transcript.
class ChatReadingFeedback {
  constructor({viewport,hasContent,retry}){
    this.hasContent=hasContent;
    this.root=document.createElement('div');this.root.className='chat-reading-feedback';
    this.root.setAttribute('role','status');this.root.setAttribute('aria-live','polite');
    this.button=document.createElement('button');this.button.type='button';this.button.className='plain';
    this.button.onclick=()=>{if(this.state==='error')retry();};
    this.root.append(this.button);viewport.prepend(this.root);
  }
  begin(source='manual'){
    // Automatic catch-up must not pulse a refresh notice on every live event.
    // Keep an existing failure actionable until a successful page clears it.
    if(source==='live')return;
    if(this.disposed||this.state==='loading')return;
    this.state='loading';this.button.disabled=true;
    clearTimeout(this.timer);
    if(this.root.classList.contains('is-visible'))this.render();
    else this.timer=setTimeout(()=>{if(this.state==='loading')this.render();},250);
  }
  render(){
    if(this.disposed||!this.state)return;
    const text=this.state==='error'?'暂未更新，点击重试':this.hasContent()?'正在刷新…':'正在加载…';
    const label=window.BridgeI18n?.t(text)||text;
    this.root.dataset.state=this.state;
    if(this.state==='loading'){
      const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
      svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('aria-hidden','true');svg.setAttribute('class','chat-reading-spinner');
      const track=document.createElementNS(ns,'circle');
      track.setAttribute('cx','8');track.setAttribute('cy','8');track.setAttribute('r','6');
      track.setAttribute('fill','none');track.setAttribute('stroke','currentColor');track.setAttribute('stroke-opacity','.24');track.setAttribute('stroke-width','1.8');
      const arc=document.createElementNS(ns,'path');
      arc.setAttribute('d','M8 2a6 6 0 0 1 6 6');arc.setAttribute('fill','none');
      arc.setAttribute('stroke','currentColor');arc.setAttribute('stroke-width','1.8');arc.setAttribute('stroke-linecap','round');
      if(!window.matchMedia?.('(prefers-reduced-motion:reduce)').matches){
        const anim=document.createElementNS(ns,'animateTransform');
        anim.setAttribute('attributeName','transform');anim.setAttribute('type','rotate');
        anim.setAttribute('from','0 8 8');anim.setAttribute('to','360 8 8');
        anim.setAttribute('dur','0.75s');anim.setAttribute('repeatCount','indefinite');
        arc.append(anim);
      }
      svg.append(track,arc);
      this.button.replaceChildren(svg,label);
    }else this.button.textContent=label;
    this.button.disabled=this.state!=='error';
    this.root.classList.add('is-visible');
  }
  contentChanged(){if(this.root.classList.contains('is-visible'))this.render();}
  finish(){clearTimeout(this.timer);this.state=null;delete this.root.dataset.state;this.root.classList.remove('is-visible');}
  fail(){clearTimeout(this.timer);this.state='error';this.render();}
  dispose(){this.disposed=true;clearTimeout(this.timer);this.root.remove();}
}

// Transport chunks are an implementation detail. Only body identity/version and
// the server's Unicode offsets may advance a reply; never concatenate stale edits.
async function readCompleteChatMessage({row,read,current,initial,onPart}){
  let result=initial?.version===row.version?initial:null;
  if(result?.next===null)return result;
  let offset=result?.next||0;
  while(current()){
    const part=await read(offset);
    if(!current())return null;
    if(!part||part.key!==row.key||part.version!==row.version||part.offset!==offset||
       part.next!==null&&(!Number.isInteger(part.next)||part.next<=offset))
      throw Error(window.BridgeI18n?.t('读取完整正文失败，请重试')||'读取完整正文失败，请重试');
    result={...result,...part,text:(offset?result?.text||'':'')+part.text};
    onPart?.(result,part);
    if(part.next===null)return result;
    offset=part.next;
  }
  return null;
}

window.BridgeChatReading={feedback:options=>new ChatReadingFeedback(options),complete:readCompleteChatMessage};
