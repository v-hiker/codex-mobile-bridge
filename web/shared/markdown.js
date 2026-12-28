'use strict';
(() => {
  const markdown = window.markdownit({html:false, linkify:true, breaks:true});
  // Relax * and ~ delimiter flanking for CJK characters and full-width punctuation
  // (e.g. **步骤 1：**开始, **重点（说明）**后续, **50%**提升) without affecting _.
  if (!markdown.inline.State.prototype.__bridgeCjkPatched) {
    const origScanDelims = markdown.inline.State.prototype.scanDelims;
    const isCjkChar = code =>
      code >= 0x3400 && code <= 0x4DBF ||
      code >= 0x4E00 && code <= 0x9FFF ||
      code >= 0xF900 && code <= 0xFAFF ||
      code >= 0x3040 && code <= 0x30FF ||
      code >= 0xAC00 && code <= 0xD7AF;
    const isCjkPunct = code =>
      code >= 0x3000 && code <= 0x303F ||
      code >= 0xFF01 && code <= 0xFF65 ||
      code >= 0x2018 && code <= 0x201F ||
      code >= 0xFE30 && code <= 0xFE6B;
    const readPrevCode = (src, pos) => {
      if (pos <= 0) return 0x20;
      const code = src.charCodeAt(pos - 1);
      if ((code & 0xFC00) === 0xDC00 && pos >= 2) {
        const lead = src.charCodeAt(pos - 2);
        if ((lead & 0xFC00) === 0xD800) return 0x10000 + ((lead - 0xD800) << 10) + (code - 0xDC00);
      }
      return code;
    };
    const readNextCode = (src, pos, max) => {
      if (pos >= max) return 0x20;
      const code = src.charCodeAt(pos);
      if ((code & 0xFC00) === 0xD800 && pos + 1 < max) {
        const trail = src.charCodeAt(pos + 1);
        if ((trail & 0xFC00) === 0xDC00) return 0x10000 + ((code - 0xD800) << 10) + (trail - 0xDC00);
      }
      return code;
    };
    markdown.inline.State.prototype.scanDelims = function(start, canSplitWord) {
      const res = origScanDelims.call(this, start, canSplitWord);
      const marker = this.src.charCodeAt(start);
      if ((marker !== 0x2A && marker !== 0x7E) || (res.can_open && res.can_close)) return res;
      const utils = markdown.utils;
      const prevCode = readPrevCode(this.src, start);
      const nextCode = readNextCode(this.src, start + res.length, this.posMax);
      const isWs = code => utils.isWhiteSpace(code) || utils.isSpace(code);
      const isPunct = code => utils.isMdAsciiPunct(code) || utils.isPunctChar(utils.fromCodePoint(code));
      const prevWs = isWs(prevCode), nextWs = isWs(nextCode);
      const prevPunct = isPunct(prevCode), nextPunct = isPunct(nextCode);
      if (!res.can_open && !nextWs && nextPunct && (isCjkChar(prevCode) || isCjkPunct(nextCode))) {
        res.can_open = true;
      }
      if (!res.can_close && !prevWs && prevPunct && (isCjkChar(nextCode) || isCjkPunct(prevCode))) {
        res.can_close = true;
      }
      return res;
    };
    markdown.inline.State.prototype.__bridgeCjkPatched = true;
  }
  // Math delimiters must be consumed before Markdown removes backslash escapes.
  markdown.use(texmath, {engine:window.katex, delimiters:['brackets','dollars']});
  window.BridgeOutputDirectives?.install(markdown);
  window.BridgeVisualize?.install(markdown);

  // Attribute-free safe HTML tags rendered strictly as DOM nodes (never raw innerHTML).
  const safeInlineTagSet = new Set(['kbd','sub','sup','mark','u','ins','del','s','b','strong','i','em','code']);
  const safeInlineBrRe = /^<br[ \t]*\/?>/i;
  const safeInlineOpenRe = /^<(kbd|sub|sup|mark|u|ins|del|s|b|strong|i|em|code)>/i;
  const safeBlockHrRe = /^<hr[ \t]*\/?>[ \t]*$/i;
  const safeDetailsOpenRe = /^<details([ \t]+open)?>(?:[ \t]*<summary>(.*)<\/summary>)?[ \t]*$/i;
  const safeDetailsCloseRe = /^<\/details>[ \t]*$/i;
  const safeSummaryLineRe = /^<summary>(.*)<\/summary>[ \t]*$/i;
  const safeSummaryOpenRe = /^<summary>[ \t]*$/i;
  const safeSummaryCloseRe = /^<\/summary>[ \t]*$/i;
  const alertLabels = {note:'备注', tip:'提示', important:'重要', warning:'注意', caution:'警告'};

  markdown.inline.ruler.after('autolink', 'safe_inline_html', (state, silent) => {
    const start = state.pos;
    if (state.src.charCodeAt(start) !== 0x3C) return false;
    const head = state.src.slice(start, Math.min(state.posMax, start + 16));
    const brMatch = safeInlineBrRe.exec(head);
    if (brMatch) {
      if (!silent) state.push('hardbreak', 'br', 0);
      state.pos = start + brMatch[0].length;
      return true;
    }
    const openMatch = safeInlineOpenRe.exec(head);
    if (!openMatch) return false;
    const tag = openMatch[1].toLowerCase();
    if (!safeInlineTagSet.has(tag)) return false;
    const depth = state.env._safeHtmlDepth || 0;
    if (depth >= 8) return false;
    const missed = state._safeHtmlMissed || (state._safeHtmlMissed = new Set());
    if (missed.has(tag)) return false;
    const contentStart = start + openMatch[0].length;
    const openTagLen = openMatch[0].length;
    const closeTag = '</' + tag + '>';
    const closeTagLen = closeTag.length;
    let closeStart = -1, closeEnd = -1;
    if (tag === 'code') {
      const idx = state.src.slice(contentStart, state.posMax).toLowerCase().indexOf(closeTag);
      if (idx >= 0) {
        closeStart = contentStart + idx;
        closeEnd = closeStart + closeTagLen;
      }
    } else {
      let pos = contentStart, openCount = 1;
      const openTagLower = '<' + tag + '>';
      while (pos < state.posMax) {
        const ch = state.src.charCodeAt(pos);
        if (ch === 0x5C /* \ */ && pos + 1 < state.posMax) {
          pos += 2;
          continue;
        }
        if (ch === 0x60 /* ` */) {
          let tickEnd = pos;
          while (tickEnd < state.posMax && state.src.charCodeAt(tickEnd) === 0x60) tickEnd++;
          const tickLen = tickEnd - pos;
          let scan = tickEnd, matched = false;
          while (scan < state.posMax) {
            if (state.src.charCodeAt(scan) === 0x60) {
              let runEnd = scan;
              while (runEnd < state.posMax && state.src.charCodeAt(runEnd) === 0x60) runEnd++;
              if (runEnd - scan === tickLen) { pos = runEnd; matched = true; break; }
              scan = runEnd;
            } else scan++;
          }
          if (!matched) pos = tickEnd;
          continue;
        }
        if (ch === 0x3C /* < */) {
          if (pos + closeTagLen <= state.posMax && state.src.slice(pos, pos + closeTagLen).toLowerCase() === closeTag) {
            openCount--;
            if (openCount === 0) {
              closeStart = pos;
              closeEnd = pos + closeTagLen;
              break;
            }
            pos += closeTagLen;
            continue;
          }
          if (pos + openTagLen <= state.posMax && state.src.slice(pos, pos + openTagLen).toLowerCase() === openTagLower) {
            openCount++;
            pos += openTagLen;
            continue;
          }
        }
        pos++;
      }
    }
    if (closeStart < 0) {
      missed.add(tag);
      return false;
    }
    if (closeStart === contentStart) return false;
    if (!silent) {
      if (tag === 'code') {
        const tok = state.push('code_inline', 'code', 0);
        tok.content = state.src.slice(contentStart, closeStart);
      } else {
        state.push('safe_html_open', tag, 1);
        const inner = [];
        state.env._safeHtmlDepth = depth + 1;
        try {
          state.md.inline.parse(state.src.slice(contentStart, closeStart), state.md, state.env, inner);
        } finally {
          state.env._safeHtmlDepth = depth;
        }
        for (const tok of inner) state.tokens.push(tok);
        state.push('safe_html_close', tag, -1);
      }
    }
    state.pos = closeEnd;
    return true;
  });

  markdown.block.ruler.before('html_block', 'safe_html_hr', (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const pos = state.bMarks[startLine] + state.tShift[startLine];
    const lineText = state.src.slice(pos, state.eMarks[startLine]);
    if (!safeBlockHrRe.test(lineText)) return false;
    if (silent) return true;
    const tok = state.push('hr', 'hr', 0);
    tok.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  }, {alt:['paragraph','reference','blockquote','list']});

  markdown.block.ruler.before('html_block', 'safe_html_details', (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const detailsDepth = state.env._safeDetailsDepth || 0;
    if (detailsDepth >= 6) return false;
    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const firstLine = state.src.slice(startPos, state.eMarks[startLine]);
    const openMatch = safeDetailsOpenRe.exec(firstLine);
    if (!openMatch) return false;
    let closeLine = -1, depth = 1, fenceChar = '', fenceLen = 0;
    for (let line = startLine + 1; line < endLine; line++) {
      const text = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
      const fenceMatch = /^(`{3,}|~{3,})/.exec(text);
      if (fenceMatch) {
        if (!fenceChar) {
          fenceChar = fenceMatch[1][0];
          fenceLen = fenceMatch[1].length;
        } else if (fenceMatch[1][0] === fenceChar && fenceMatch[1].length >= fenceLen && !text.slice(fenceMatch[1].length).trim()) {
          fenceChar = '';
          fenceLen = 0;
        }
        continue;
      }
      if (fenceChar) continue;
      if (safeDetailsOpenRe.test(text)) depth++;
      else if (safeDetailsCloseRe.test(text)) {
        depth--;
        if (depth === 0) { closeLine = line; break; }
      }
    }
    if (closeLine < 0) return false;
    if (silent) return true;
    let summaryText = openMatch[2] !== undefined ? openMatch[2] : null;
    let bodyStartLine = startLine + 1;
    if (summaryText === null) {
      let probe = startLine + 1;
      while (probe < closeLine && !state.src.slice(state.bMarks[probe] + state.tShift[probe], state.eMarks[probe]).trim()) probe++;
      if (probe < closeLine) {
        const probeText = state.src.slice(state.bMarks[probe] + state.tShift[probe], state.eMarks[probe]);
        const single = safeSummaryLineRe.exec(probeText);
        if (single) {
          summaryText = single[1];
          bodyStartLine = probe + 1;
        } else if (safeSummaryOpenRe.test(probeText)) {
          for (let line = probe + 1; line < closeLine; line++) {
            const lineText = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
            if (safeSummaryCloseRe.test(lineText)) {
              const parts = [];
              for (let k = probe + 1; k < line; k++) parts.push(state.src.slice(state.bMarks[k] + state.tShift[k], state.eMarks[k]));
              summaryText = parts.join('\n').trim();
              bodyStartLine = line + 1;
              break;
            }
          }
        }
      }
    }
    const openTok = state.push('safe_details_open', 'details', 1);
    openTok.block = true;
    openTok.map = [startLine, closeLine + 1];
    openTok.meta = {open:Boolean(openMatch[1])};
    if (summaryText !== null) {
      state.push('safe_summary_open', 'summary', 1);
      const inlineTok = state.push('inline', '', 0);
      inlineTok.content = summaryText;
      inlineTok.children = [];
      state.push('safe_summary_close', 'summary', -1);
    }
    const oldParent = state.parentType;
    const oldLineMax = state.lineMax;
    state.parentType = 'details';
    state.lineMax = closeLine;
    state.env._safeDetailsDepth = detailsDepth + 1;
    try {
      state.md.block.tokenize(state, bodyStartLine, closeLine);
    } finally {
      state.parentType = oldParent;
      state.lineMax = oldLineMax;
      state.env._safeDetailsDepth = detailsDepth;
    }
    const closeTok = state.push('safe_details_close', 'details', -1);
    closeTok.block = true;
    state.line = closeLine + 1;
    return true;
  }, {alt:['paragraph','reference','blockquote','list']});

  markdown.core.ruler.after('inline', 'task_lists', state => {
    const tokens = state.tokens;
    const listStack = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.type === 'bullet_list_open' || tok.type === 'ordered_list_open') listStack.push(tok);
      else if (tok.type === 'bullet_list_close' || tok.type === 'ordered_list_close') listStack.pop();
      else if (tok.type === 'list_item_open' && tokens[i + 1]?.type === 'paragraph_open' && tokens[i + 2]?.type === 'inline') {
        const children = tokens[i + 2].children;
        const first = children?.[0];
        if (!first || first.type !== 'text') continue;
        const match = /^\[([ xX])\](?:[ \t]+|$)/.exec(first.content);
        if (!match) continue;
        first.content = first.content.slice(match[0].length);
        tok.meta = {...(tok.meta || {}), task:true, checked:match[1] !== ' '};
        const parentList = listStack[listStack.length - 1];
        if (parentList) parentList.meta = {...(parentList.meta || {}), hasTasks:true};
      }
    }
  });

  markdown.core.ruler.after('task_lists', 'gfm_alerts', state => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.type !== 'blockquote_open') continue;
      const pOpen = tokens[i + 1], inline = tokens[i + 2], pClose = tokens[i + 3];
      if (pOpen?.type !== 'paragraph_open' || inline?.type !== 'inline' || pClose?.type !== 'paragraph_close') continue;
      const children = inline.children;
      const first = children?.[0];
      if (!first || first.type !== 'text') continue;
      const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i.exec(first.content);
      if (!match) continue;
      const next = children[1];
      if (next && next.type !== 'softbreak' && next.type !== 'hardbreak') continue;
      tok.meta = {...(tok.meta || {}), alert:match[1].toLowerCase()};
      children.splice(0, next ? 2 : 1);
      if (!children.length) {
        pOpen.hidden = true;
        inline.hidden = true;
        pClose.hidden = true;
      }
    }
  });

  const tags = new Set(['p','h1','h2','h3','h4','h5','h6','ul','ol','li','strong','em','s','b','i','u','ins','del','kbd','sub','sup','mark','blockquote','hr','br','table','thead','tbody','tr','th','td','details','summary']);

  // Browsers can stop laying out a single long text run even though its
  // remaining characters are still in the DOM. Split only parsed literals,
  // so Markdown syntax and the original text used for copying stay intact.
  const layoutChunk=16*1024;
  function appendLiteral(parent,value) {
    if(value.length<=layoutChunk*4){
      parent.append(document.createTextNode(value));
      return;
    }
    for(let start=0;start<value.length;){
      let end=Math.min(start+layoutChunk,value.length);
      if(end<value.length){
        const line=value.slice(end-4096,end).lastIndexOf('\n');
        if(line>=0)end=end-4096+line+1;
        else if(/[\udc00-\udfff]/.test(value[end])||value[end-1]==='\r')end--;
      }
      const run=document.createElement('span');
      run.className='markdown-run';
      run.textContent=value.slice(start,end);
      parent.append(run);start=end;
    }
  }

  function fileIcon(element,file) {
    if(!file || !window.BridgeUIIcons)return;
    // Host references can be images without permission to load an inline preview.
    const name=file.name || file.reference || '';
    const icon=file.image || /\.(?:png|jpe?g|gif|webp|avif|bmp|heic|svg)$/i.test(name)?'image':
      /\.(?:apk|aab|ipa|hap|dmg|pkg|exe|msi|deb|rpm|zip|tar|gz|7z)$/i.test(name)?'download':'document';
    element.append(window.BridgeUIIcons.create(icon));
  }

  // Build nodes from parsed tokens; model output never becomes executable HTML.
  window.renderMarkdown = function(node, text, files = [], fileUrl = () => '', options = {}) {
    const body = document.createElement('div');
    body.className = 'markdown-body';
    const documents = new Map((options.documents || []).filter(doc => doc.reference && options.onDocument)
      .flatMap(doc => [doc.reference, ...(doc.references || [])].map(ref => [markdown.normalizeLink(ref), doc])));
    const artifacts = new Map(files.filter(file => !file.visualization).flatMap(file =>
      [file.reference, ...(file.references || [])].flatMap(reference =>
        [reference, markdown.utils.unescapeAll(reference)].map(value => [markdown.normalizeLink(value), file]))));
    function parse(source) {
      const validate = markdown.validateLink;
      // Only server-authorized file URLs may pass the parser's local-URL filter.
      // Rendering still replaces them with authenticated gateway routes below.
      markdown.validateLink = reference => validate(reference) || /^file:\/\//i.test(reference) && (artifacts.has(reference) || documents.has(reference));
      try { return markdown.parse(source, {chatAssistant:node.__visualizeAssistant===true,chatImagePaths:(node.__chatAttachments||[]).filter(item=>/image/i.test(item.type||item.kind||'')).map(item=>item.path).filter(Boolean)}); }
      finally { markdown.validateLink = validate; }
    }
    function target(reference) {
      const file = artifacts.get(reference);
      if (file) return {url:fileUrl(file), file};
      if (window.BridgeOutputDirectives?.isReviewTarget(reference)) return {url:reference, review:true};
      if (/^https?:\/\//i.test(reference)) return {url:reference};
      return null;
    }
    function link(url, title) {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      if (window.BridgeOutputDirectives?.isReviewTarget(url)) anchor.onclick=event=>{event.preventDefault();window.BridgeOutputDirectives?.review(url);};
      if (title) anchor.title = title;
      return anchor;
    }
    let codeIndex=0;
    const lines=String(text || '').split(/\r?\n/);
    function completeFence(token) {
      if (!token.map || !token.markup) return false;
      const last=(lines[token.map[1]-1] || '').replace(/^[ \t]*(?:>[ \t]*)+/, '');
      const marker=token.markup[0], count=token.markup.length;
      return new RegExp('^[ \\t]*'+(marker==='`'?'`':'~')+'{'+count+',}[ \\t]*$').test(last);
    }
    function appendTokens(tokens, root) {
      const parents = [root];
      const media = new Map();
      for (const token of tokens) {
        if (token.hidden) continue;
        const parent = parents[parents.length - 1];
        if (token.type === 'inline') {
          const children=token.children || [];
          if(token.content.length>layoutChunk*4&&children.every(t=>['text','softbreak','hardbreak'].includes(t.type)))
            appendLiteral(parent,children.map(t=>t.type==='text'?t.content:'\n').join(''));
          else appendTokens(children, parent);
        } else if (token.type.startsWith('math_')) {
          const display = token.block || token.type === 'math_inline_double';
          const formula = document.createElement(token.block ? 'div' : 'span');
          formula.className = display ? 'math-display' : 'math-inline';
          const expression = document.createElement('span');
          formula.append(expression);
          const source = () => { const code=document.createElement('code');code.textContent=token.content;expression.replaceChildren(code); };
          const render = () => {
            try { window.katex.render(token.content, expression, {
              displayMode:display, throwOnError:true, trust:false,
              maxExpand:1000, maxSize:20, strict:'ignore'
            }); } catch { source(); }
          };
          if(window.katex)render();
          else {
            source();
            // Only replace this formula, never rerender the message or composer.
            const load = () => window.BridgeFeatures?.load('math').then(() => {
              if(formula.isConnected)render();
            }).catch(() => {
              if(!formula.isConnected)return;
              const retry=document.createElement('button');retry.type='button';retry.className='plain';
              retry.textContent=typeof BridgeI18n==='undefined'?'重试':BridgeI18n.t('重试');
              retry.onclick=()=>{retry.remove();load();};expression.append(retry);
            });
            load();
          }
          if (token.type.endsWith('_eqno')) {
            const number = document.createElement('span');
            number.className = 'math-number';
            number.textContent = '(' + token.info + ')';
            formula.append(number);
          }
          parent.append(formula);
        } else if (token.type === 'visualize') {
          if (node.__visualizeContext && node.__visualizeAssistant) parent.append(window.BridgeVisualize.create(token.meta, {owner:node, resolve:reference => files.find(file => file.visualization && file.reference === reference)}));
          else parent.append(document.createTextNode(token.content));
        } else if (token.type === 'output_directive') {
          parent.append(window.BridgeOutputDirectives.create(token.meta, reference => {
            const file=artifacts.get(markdown.normalizeLink(reference));
            return file ? {url:fileUrl(file),file} : null;
          }));
        } else if (token.type === 'text') {
          appendLiteral(parent,token.content);
        } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
          parent.append(document.createElement('br'));
        } else if (token.type === 'code_inline' || token.type === 'code_block' || token.type === 'fence') {
          const code = document.createElement('code');
          appendLiteral(code,token.content);
          if (token.type === 'code_inline') parent.append(code);
          else {
            const index=codeIndex++;
            const getSource=()=>{
              if(!options.fullText)return token.content;
              const extract=complete=>{
                const blocks=parse(complete).filter(t=>t.type==='fence'||t.type==='code_block');
                if(!blocks[index])throw Error('读取完整正文失败，请重试');
                return blocks[index].content;
              };
              const complete=options.fullText();
              return typeof complete==='string'?extract(complete):Promise.resolve(complete).then(extract);
            };
            if(token.type==='fence' && /^mermaid(?:\s|$)/i.test(token.info.trim()) && completeFence(token) && window.BridgeMermaidCards){
              parent.append(window.BridgeMermaidCards.create(token.content,{owner:node,index,getSource}));
              continue;
            }
            const pre = document.createElement('pre');
            pre.append(code);
            const wrapper=document.createElement('div');wrapper.className='code-block';
            const syntax=window.BridgeCodeSyntax, language=syntax.languageFor(token.info);
            const header=document.createElement('div');header.className='code-header';
            const label=document.createElement('span');label.className='code-language';label.dataset.language=language || '';label.textContent=syntax.label(language);
            const button=document.createElement('button');button.className='plain code-copy';button.type='button';button.textContent=typeof BridgeI18n==='undefined'?'复制代码':BridgeI18n.t('复制代码');
            button.onclick=()=>window.BridgeClipboard?.copy(getSource,button);
            header.append(label,button);wrapper.append(header,pre);parent.append(wrapper);
            if(language && syntax.eligible(token.content)){
              const highlight=()=>{code.replaceChildren();syntax.append(code,syntax.tokenize(token.content,language));};
              if(window.Prism)highlight();
              else window.BridgeFeatures?.load('syntax').then(()=>{if(code.isConnected)highlight();}).catch(()=>{});
            }
          }
        } else if (token.type === 'image') {
          const destination = target(token.attrGet('src') || '');
          const label = token.content || destination?.file?.name || '图片';
          if (destination?.file?.image) {
            const image = document.createElement('img');
            image.className = 'artifact-image';
            image.decoding = 'async';
            image.alt = label;
            image.loading = 'lazy';
            image.dataset.imagePreview = destination.url; image.dataset.imageName = label;
            image.tabIndex = 0; image.setAttribute('role', 'button');
            parent.append(image);
            if (window.BridgeCloudImageSource) window.BridgeCloudImageSource(image, destination.url);
            else image.src = destination.url;
          } else if (destination) {
            // Remote images remain links instead of making background requests.
            const anchor = link(destination.url, token.attrGet('title'));
            fileIcon(anchor, destination.file);
            anchor.append(document.createTextNode(label));
            parent.append(anchor);
            const player=destination.file && window.BridgeChatMedia?.create(destination.file.name,destination.url);
            if(player)parent.append(player);
          } else parent.append(document.createTextNode(label));
        } else if (token.nesting === -1) {
          const closed=parents.pop(),player=media.get(closed);
          if(player)parents[parents.length-1].append(player);
        } else {
          let element;
          if (token.type === 'link_open') {
            const reference = token.attrGet('href') || '', doc = documents.get(reference);
            const destination = doc ? null : target(reference);
            if (doc) {
              element = document.createElement('button');
              element.type = 'button';
              element.className = 'ds-document-link';
              element.onclick = () => options.onDocument(doc);
            } else element = destination ? link(destination.url, token.attrGet('title')) : document.createElement('span');
            fileIcon(element, doc || destination?.file);
            if(destination?.file){element.dataset.chatFilePath=destination.file.reference||destination.file.path||'';element.dataset.chatFileName=destination.file.name||'';}
            if (destination?.file?.image) { element.dataset.imagePreview = destination.url; element.dataset.imageName = destination.file.name; }
            const player=destination?.file && window.BridgeChatMedia?.create(destination.file.name,destination.url);
            if(player)media.set(element,player);
          } else if (tags.has(token.tag)) {
            element = document.createElement(token.tag);
            if (token.tag === 'ol' && token.attrGet('start')) element.start = Number(token.attrGet('start'));
            const alignment = /^text-align:(left|center|right)$/.exec(token.attrGet('style') || '');
            if (alignment) element.className = 'align-' + alignment[1];
            if (token.tag === 'details') {
              element.className = 'markdown-details';
              if (token.meta?.open) element.open = true;
            }
            if ((token.tag === 'ul' || token.tag === 'ol') && token.meta?.hasTasks) {
              element.classList.add('markdown-task-list');
            }
            if (token.tag === 'li' && token.meta?.task) {
              element.classList.add('markdown-task-item');
              if (token.meta.checked) element.classList.add('is-checked');
              const checkbox = document.createElement('input');
              checkbox.type = 'checkbox';
              checkbox.className = 'markdown-task-checkbox';
              checkbox.checked = !!token.meta.checked;
              checkbox.disabled = true;
              checkbox.tabIndex = -1;
              const statusLabel = token.meta.checked ? '已完成' : '未完成';
              checkbox.setAttribute('aria-label', typeof BridgeI18n === 'undefined' ? statusLabel : BridgeI18n.t(statusLabel));
              element.append(checkbox);
            }
            if (token.tag === 'blockquote' && token.meta?.alert) {
              const kind = token.meta.alert;
              element.className = 'markdown-alert markdown-alert-' + kind;
              const title = document.createElement('p');
              title.className = 'markdown-alert-title';
              const label = alertLabels[kind] || kind;
              title.textContent = typeof BridgeI18n === 'undefined' ? label : BridgeI18n.t(label);
              element.append(title);
            }
          } else continue;
          if (token.tag === 'table') {
            const scroll = document.createElement('div');
            scroll.className = 'markdown-table';
            scroll.tabIndex = 0;
            scroll.setAttribute('role', 'region');
            scroll.setAttribute('aria-label', '表格，可横向滚动');
            scroll.append(element);
            parent.append(scroll);
          } else parent.append(element);
          if (token.nesting === 1) parents.push(element);
        }
      }
    }
    appendTokens(parse(String(text || '')), body);
    node.append(body);
  };
})();
