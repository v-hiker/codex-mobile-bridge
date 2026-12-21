'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function makeDom() {
  class FakeNode {
    constructor(tagName) {
      this.tagName = tagName;
      this.nodeType = tagName === '#text' ? 3 : 1;
      this.children = [];
      this.parentElement = null;
      this.attributes = {};
      this.dataset = {};
      this._text = '';
      this.className = '';
      this.open = false;
      this.checked = false;
      this.disabled = false;
      this.tabIndex = 0;
      this.type = '';
      this.start = 1;
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: (...names) => {
          this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' ');
        },
        remove: (...names) => {
          this.className = this.className.split(/\s+/).filter(n => !names.includes(n)).join(' ');
        },
      };
    }
    get textContent() {
      return this.nodeType === 3 ? this._text : this._text + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        const child = typeof n === 'string' ? createTextNode(n) : n;
        child.parentElement = this;
        this.children.push(child);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    allElements() {
      const out = [];
      const walk = node => {
        if (node.nodeType === 1) out.push(node);
        for (const c of node.children) walk(c);
      };
      for (const c of this.children) walk(c);
      return out;
    }
    queryAll(pred) {
      return this.allElements().filter(pred);
    }
    queryTag(tag) {
      const upper = tag.toUpperCase();
      return this.queryAll(el => el.tagName === upper);
    }
    queryFirst(tag) {
      return this.queryTag(tag)[0] || null;
    }
    attrNames() {
      const names = new Set(Object.keys(this.attributes));
      if (this.className) names.add('class');
      return [...names];
    }
  }
  const createTextNode = text => {
    const n = new FakeNode('#text');
    n._text = String(text ?? '');
    return n;
  };
  const document = {
    createElement: tag => new FakeNode(tag.toUpperCase()),
    createTextNode,
  };
  return { document, FakeNode };
}

function makeRenderer({ language = 'zh' } = {}) {
  const { document } = makeDom();
  const dict = language === 'en' ? require('../web/shared/i18n-en.js') : {};
  const ctx = vm.createContext({
    document,
    atob,
    btoa,
    TextDecoder,
    Uint8Array,
    URL,
    BridgeI18n: { t: s => (language === 'en' && Object.hasOwn(dict, s) ? dict[s] : s) },
    BridgeCodeSyntax: {
      languageFor: info => String(info || '').trim().split(/\s+/)[0] || '',
      label: lang => lang || '',
      eligible: () => false,
      tokenize: text => [text],
      append: () => {},
    },
  });
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/vendor/markdown-it.min.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/vendor/texmath.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/shared/markdown.js'), 'utf8'), ctx);
  return text => {
    const host = document.createElement('div');
    ctx.renderMarkdown(host, text, [], () => '');
    return host;
  };
}

test('table cells and emphasis render <br>, <br/> and <BR /> as real line breaks', () => {
  const render = makeRenderer();
  const host = render(
    '| 工具 | 一句话定位 |\n| --- | --- |\n| **Codex / Antigravity<br>OpenCode<br>Pi** | • 第一行<br/>• 第二行<BR />• 第三行 |'
  );
  const tds = host.queryTag('td');
  assert.equal(tds.length, 2);
  assert.equal(tds[0].queryTag('br').length, 2);
  assert.equal(tds[1].queryTag('br').length, 2);
  assert.equal(tds[0].queryTag('strong').length, 1);
  assert.equal(host.textContent.includes('<br>'), false);
  assert.equal(host.textContent.includes('<br/>'), false);
  assert.equal(host.textContent.includes('<BR />'), false);
});

test('inline code, fenced code, escaped tags and attributed <br> remain literal text', () => {
  const render = makeRenderer();
  const host = render('行内 `<br>` 与转义 \\<br> 以及带属性 <br onload="alert(1)">\n\n```html\n<br>\n```');
  assert.equal(host.queryTag('br').length, 0);
  assert.equal(host.queryFirst('code').textContent, '<br>');
  assert.ok(host.textContent.includes('<br onload="alert(1)">'));
  assert.ok(host.queryTag('pre')[0].textContent.includes('<br>'));
});

test('attribute-free paired inline HTML tags render safely and ignore unclosed or empty tags', () => {
  const render = makeRenderer();
  const host = render(
    '按 <kbd>Ctrl</kbd>+<kbd>K</kbd>，H<sub>2</sub>O，x<sup>2</sup>，<mark>高亮</mark>，<u>下划线</u>，<ins>新增</ins>，<del>旧</del>，<b>Codex<br>Pi</b>，<i>斜体</i>，<code>raw</code>，<b>`</b>`</b>，<b>unclosed 和 <b></b>'
  );
  for (const tag of ['kbd', 'sub', 'sup', 'mark', 'u', 'ins', 'del', 'b', 'i', 'code']) {
    assert.ok(host.queryTag(tag).length >= 1, `expected <${tag}> to render`);
  }
  const bolds = host.queryTag('b');
  assert.equal(bolds[0].queryTag('br').length, 1);
  assert.equal(bolds[1].queryFirst('code').textContent, '</b>');
  assert.ok(host.textContent.includes('<b>unclosed'));
  assert.ok(host.textContent.includes('<b></b>'));
  assert.equal(host.queryTag('code')[0].textContent, 'raw');
});

test('dangerous HTML tags and attributes stay literal with zero on* or style attributes', () => {
  const render = makeRenderer();
  const host = render(
    '<script>window.pwn=1</script>\n\n<img src=x onerror=alert(1)>\n\n<b onclick=alert(1)>x</b>\n\n<details onmouseover=alert(1)><summary>s</summary>y</details>\n\n<span style="color:red">red</span>'
  );
  for (const tag of ['script', 'img', 'iframe', 'svg', 'style', 'span', 'details']) {
    assert.equal(host.queryTag(tag).length, 0, `unexpected <${tag}>`);
  }
  assert.equal(host.queryTag('b').length, 0);
  for (const el of host.allElements()) {
    for (const name of el.attrNames()) {
      assert.equal(/^on|^style$/i.test(name), false, `forbidden attribute ${name} on <${el.tagName}>`);
    }
  }
  assert.ok(host.textContent.includes('<b onclick=alert(1)>x</b>'));
});

test('block <hr> and paired <details>/<summary> render cleanly and skip fenced closing tags', () => {
  const render = makeRenderer();
  const host = render(
    '上文\n\n<hr/>\n\n<details open>\n<summary>展开看 **详情**</summary>\n\n内部 **加粗**\n\n```html\n</details>\n```\n</details>\n\n<details>\n<summary>未闭合</summary>\n正文'
  );
  assert.equal(host.queryTag('hr').length, 1);
  const details = host.queryTag('details');
  assert.equal(details.length, 1);
  assert.equal(details[0].open, true);
  assert.ok(details[0].classList.contains('markdown-details'));
  const summary = details[0].queryFirst('summary');
  assert.equal(summary.queryFirst('strong').textContent, '详情');
  assert.ok(details[0].queryFirst('pre').textContent.includes('</details>'));
  assert.ok(host.textContent.includes('<details>\n<summary>未闭合</summary>') || host.textContent.includes('未闭合'));
});

test('CJK punctuation adjacent emphasis and strikethrough work without altering ASCII identifiers or math', () => {
  const render = makeRenderer();
  const cases = [
    ['**步骤 1：**开始执行', 'strong', '步骤 1：'],
    ['**重点（说明）**后续文字', 'strong', '重点（说明）'],
    ['这是**“引号”**测试', 'strong', '“引号”'],
    ['**50%**提升', 'strong', '50%'],
    ['这是**（重要）**说明', 'strong', '（重要）'],
    ['**`code`：**说明', 'strong', 'code：'],
    ['~~旧方案（已废弃）~~新方案', 's', '旧方案（已废弃）'],
  ];
  for (const [input, tag, expected] of cases) {
    const host = render(input);
    assert.equal(host.queryFirst(tag)?.textContent, expected, `failed on ${input}`);
  }
  const snake = render('foo_bar_baz');
  assert.equal(snake.queryTag('em').length, 0);
  const mathLike = render('a*(b+c)*d');
  assert.equal(mathLike.queryTag('em').length, 0);
});

test('GFM task lists render disabled checkboxes while keeping nested lists intact', () => {
  const render = makeRenderer();
  const host = render('- [x] 已完成\n  - [ ] 子项待办\n- [ ] 待办');
  const lists = host.queryTag('ul');
  assert.equal(lists.length, 2);
  assert.ok(lists[0].classList.contains('markdown-task-list'));
  assert.ok(lists[1].classList.contains('markdown-task-list'));
  const boxes = host.queryTag('input');
  assert.equal(boxes.length, 3);
  assert.deepEqual(boxes.map(b => b.checked), [true, false, false]);
  assert.ok(boxes.every(b => b.disabled === true && b.type === 'checkbox'));
  assert.equal(host.textContent.includes('[x]'), false);
  assert.equal(host.textContent.includes('[ ]'), false);
});

test('GFM alerts render semantic callouts in zh and en without affecting plain blockquotes', () => {
  const renderZh = makeRenderer({ language: 'zh' });
  const renderEn = makeRenderer({ language: 'en' });
  for (const [kind, zh, en] of [
    ['NOTE', '备注', 'Note'],
    ['TIP', '提示', 'Tip'],
    ['IMPORTANT', '重要', 'Important'],
    ['WARNING', '注意', 'Warning'],
    ['CAUTION', '警告', 'Caution'],
  ]) {
    const hostZh = renderZh(`> [!${kind}]\n> 内容`);
    const bqZh = hostZh.queryFirst('blockquote');
    assert.ok(bqZh.classList.contains('markdown-alert-' + kind.toLowerCase()));
    assert.equal(bqZh.queryFirst('p').textContent, zh);
    const hostEn = renderEn(`> [!${kind}]\n> Body`);
    assert.equal(hostEn.queryFirst('blockquote').queryFirst('p').textContent, en);
  }
  const plain = renderZh('> 普通引用');
  assert.equal(plain.queryFirst('blockquote').classList.contains('markdown-alert'), false);
});

test('streaming partial prefixes across all new syntax do not throw or hang', () => {
  const render = makeRenderer();
  const sample =
    '> [!WARNING]\n> **步骤 1：**请按 <kbd>Ctrl</kbd>+<kbd>K</kbd>\n\n' +
    '| A | B |\n| --- | --- |\n| **X<br>Y** | H<sub>2</sub>O<br/>Z |\n\n' +
    '- [x] 完成\n  - [ ] 子项\n\n<hr/>\n\n<details open>\n<summary>详情</summary>\n\n<b>`</b>`</b>\n</details>';
  for (let i = 0; i <= sample.length; i++) render(sample.slice(0, i));
});
