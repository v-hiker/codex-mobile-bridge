'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');

const include=fs.readFileSync(path.join(__dirname,'../desktop/installer.nsh'),'utf8');

test('optional uninstaller cleanup targets only the gateway user-data directory',()=>{
  assert.match(include,/Section \/o "un\.清理网关设置与缓存"/);
  assert.match(include,/\$APPDATA\\codex-mobile-bridge-desktop/);
  assert.match(include,/\$\{ifNot\} \$\{isUpdated\}/);
  assert.match(include,/GetFileAttributesW/);
  assert.match(include,/0x400/);
  assert.match(include,/Function un\.CmbCheckDataDirectory/);
  assert.match(include,/\$R2 == "claude-accounts"/);
  assert.match(include,/Call un\.CmbCheckDataDirectory/);
  assert.match(include,/\$CmbDataCleanupSafe == 1/);
  const removals=[...include.matchAll(/RMDir \/r "([^"]+)"/g)].map(match=>match[1]);
  assert.deepEqual(removals,['$0']);
  assert.doesNotMatch(include,/\$APPDATA\\Codex(?:\\|"|\s)/i);
  assert.match(include,/Codex 和其他 Agent 的账号、会话及配置不会删除/);
});

test('installer and uninstaller define custom app-running check with animated async stop page',()=>{
  assert.match(include,/!macro customCheckAppRunning/);
  assert.match(include,/nsis-stop-instances\.ps1/);
  assert.match(include,/Function CmbStopPageCreate/);
  assert.match(include,/Function CmbStopPollTimer/);
  assert.match(include,/CreateProcessW/);
  assert.match(include,/PBS_MARQUEE/);
  assert.match(include,/PBM_SETMARQUEE/);
  assert.match(include,/WM_NOTIFY_OUTER_NEXT/);
  assert.match(include,/Page custom CmbStopPageCreate CmbStopPageLeave/);
  assert.match(include,/自动停止并继续/);
});

test('installer customInit restores HKLM InstallLocation when HKCU is empty and respects /D=',()=>{
  assert.match(include,/!macro customInit[\s\S]*ReadRegStr \$R0 HKCU "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation[\s\S]*ReadRegStr \$R1 HKLM "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation[\s\S]*\$CMDLINE[\s\S]*\/D=[\s\S]*StrCpy \$INSTDIR \$R1/);
});
