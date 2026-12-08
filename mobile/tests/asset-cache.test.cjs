'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const androidDir = path.resolve(__dirname, '../android/src/io/github/try2love/codexbridge');
const read = name => fs.readFileSync(path.join(androidDir, name), 'utf8');

test('AssetDiskCache enforces origin, method, path allowlist, digest match and bounded storage', () => {
  const cache = read('AssetDiskCache.java');
  assert.match(cache, /"GET"\.equalsIgnoreCase\(request\.getMethod\(\)\)/);
  assert.match(cache, /GatewayURL\.sameOrigin\(url,\s*allowedOrigin\)/);
  assert.match(cache, /path\.startsWith\("\/api\/"\)/);
  assert.match(cache, /\[0-9a-f\]\{64\}/);
  assert.match(cache, /setInstanceFollowRedirects\(false\)/);
  assert.match(cache, /sha256Hex\(bytes\)\.equals\(version\)/);
  assert.match(cache, /MAX_BYTES\s*=\s*24L\s*\*\s*1024L\s*\*\s*1024L/);
  assert.match(cache, /Cache-Control",\s*"public, max-age=31536000, immutable"/);
});

test('MainActivity wires AssetDiskCache, WebView progress bar and Home refresh feedback', () => {
  const main = read('MainActivity.java');
  assert.match(main, /shouldInterceptRequest\s*\(WebView view,\s*WebResourceRequest request\)/);
  assert.match(main, /diskCache\(\)\.intercept\(request,\s*pageOrigin\)/);
  assert.match(main, /android\.R\.attr\.progressBarStyleHorizontal/);
  assert.match(main, /onProgressChanged\s*\(WebView view,\s*int newProgress\)/);
  assert.match(main, /L\("正在刷新…"\)/);
});

test('DshMobileActivity wires progress bar, animated reload indicator and onDestroy cleanup', () => {
  const dsh = read('DshMobileActivity.java');
  assert.match(dsh, /android\.R\.attr\.progressBarStyleHorizontal/);
  assert.match(dsh, /ObjectAnimator\.ofFloat\(reloadBtn,\s*"rotation",\s*0f,\s*360f\)/);
  assert.match(dsh, /onProgressChanged\s*\(WebView view,\s*int newProgress\)/);
  assert.match(dsh, /onDestroy\(\)\{if\(reloadSpin!=null\)\{reloadSpin\.cancel\(\);reloadSpin=null;\}/);
});
