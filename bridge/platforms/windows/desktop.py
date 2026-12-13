"""Windows process inventory and graceful desktop lifecycle primitives."""
import ctypes
import json
import os
import subprocess
import sys
from pathlib import Path

_TH32CS_SNAPPROCESS = 0x00000002
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


def _native_rows():
    from ctypes import wintypes

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ('dwSize', wintypes.DWORD),
            ('cntUsage', wintypes.DWORD),
            ('th32ProcessID', wintypes.DWORD),
            ('th32DefaultHeapID', ctypes.c_size_t),
            ('th32ModuleID', wintypes.DWORD),
            ('cntThreads', wintypes.DWORD),
            ('th32ParentProcessID', wintypes.DWORD),
            ('pcPriClassBase', wintypes.LONG),
            ('dwFlags', wintypes.DWORD),
            ('szExeFile', wintypes.WCHAR * 260),
        ]

    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32NextW.restype = wintypes.BOOL
    kernel32.GetCurrentProcessId.argtypes = []
    kernel32.GetCurrentProcessId.restype = wintypes.DWORD
    kernel32.ProcessIdToSessionId.argtypes = [wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    kernel32.ProcessIdToSessionId.restype = wintypes.BOOL
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    current_session = wintypes.DWORD()
    if not kernel32.ProcessIdToSessionId(kernel32.GetCurrentProcessId(), ctypes.byref(current_session)):
        raise ctypes.WinError(ctypes.get_last_error())
    snapshot = kernel32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if not snapshot or snapshot == _INVALID_HANDLE_VALUE:
        raise ctypes.WinError(ctypes.get_last_error())

    rows = []
    buf = ctypes.create_unicode_buffer(32768)
    proc_session = wintypes.DWORD()
    entry = PROCESSENTRY32W()
    entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
    try:
        if kernel32.Process32FirstW(snapshot, ctypes.byref(entry)):
            while True:
                pid = int(entry.th32ProcessID)
                if pid > 0 and kernel32.ProcessIdToSessionId(pid, ctypes.byref(proc_session)) and proc_session.value == current_session.value:
                    proc = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
                    if proc:
                        try:
                            size = wintypes.DWORD(len(buf))
                            if kernel32.QueryFullProcessImageNameW(proc, 0, buf, ctypes.byref(size)) and size.value > 0:
                                rows.append({'ProcessId': pid, 'ExecutablePath': buf.value})
                        finally:
                            kernel32.CloseHandle(proc)
                if not kernel32.Process32NextW(snapshot, ctypes.byref(entry)):
                    break
    finally:
        kernel32.CloseHandle(snapshot)
    return rows


def _rows(commands=False, timeout=15):
    if not commands and sys.platform == 'win32' and os.name == 'nt':
        return _native_rows()
    fields = 'ProcessId,ExecutablePath' + (',CommandLine' if commands else '')
    script = ('[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); $s=(Get-Process -Id $PID).SessionId; '
              'Get-CimInstance Win32_Process | Where-Object {$_.SessionId -eq $s -and $_.ExecutablePath} | '
              'Select-Object '+fields+' | ConvertTo-Json -Compress')
    response = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                              capture_output=True, text=True, encoding='utf-8', timeout=timeout,
                              creationflags=subprocess.CREATE_NO_WINDOW, check=True)
    rows = json.loads(response.stdout or '[]')
    return [rows] if isinstance(rows, dict) else rows


def inventory(result, match):
    for row in _rows(commands=True):
        try:
            state = match(row['ExecutablePath'])
            if state is not None:
                pid = int(row['ProcessId']); state['pids'].append(pid)
                state['commands'][pid] = row.get('CommandLine') or ''
        except (KeyError, TypeError, ValueError, OSError):
            continue


def process_inventory(executables, *, timeout=None):
    """One same-session snapshot for exact Windows executables."""
    result = {Path(path): {'pids': [], 'commands': {}} for path in executables}
    targets = {os.path.normcase(str(path.resolve())): state for path, state in result.items()}
    for row in _rows(commands=True, timeout=15 if timeout is None else timeout):
        try:
            state = targets.get(os.path.normcase(str(Path(row['ExecutablePath']).resolve())))
            if state is not None:
                pid = int(row['ProcessId'])
                state['pids'].append(pid)
                state['commands'][pid] = row.get('CommandLine') or ''
        except (KeyError, TypeError, ValueError, OSError):
            continue
    return result


def processes(matches):
    matched = []
    for row in _rows():
        try:
            if matches(row['ExecutablePath']):
                matched.append(int(row['ProcessId']))
        except (KeyError, TypeError, ValueError, OSError):
            continue
    return matched


def commands(pids):
    script = ('[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); '
              '$s=(Get-Process -Id $PID).SessionId; Get-CimInstance Win32_Process | '
              'Where-Object {$_.SessionId -eq $s} | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress')
    result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                            capture_output=True, text=True, encoding='utf-8', check=True, timeout=15,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    rows = json.loads(result.stdout or '[]')
    if isinstance(rows, dict): rows = [rows]
    return {int(row['ProcessId']): row.get('CommandLine') or '' for row in rows if int(row['ProcessId']) in pids}


def quit_process(pid):
    script = '$p=Get-Process -Id ([int]$env:CMB_GUI_PID) -ErrorAction Stop; if (-not $p.CloseMainWindow()) {exit 2}'
    subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                   env={**os.environ, 'CMB_GUI_PID': str(pid)}, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)


def terminate(pid):
    subprocess.run(['taskkill.exe', '/PID', str(pid)], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)


def start(executable, home, environment, *, arguments=(), new_instance=False, environment_unset=()):
    launcher = executable
    if new_instance and any(folder.name.casefold() == 'windowsapps' or (folder/'AppxManifest.xml').is_file()
                            for folder in Path(executable).parents):
        from .discovery_ext import application_execution_alias
        # Resolve the OS registration in the gateway's real environment first.
        # Explorer activation would discard the private environment/arguments
        # and can activate the default instance instead of creating this one.
        launcher = application_execution_alias(executable)
        if launcher is None:
            raise ValueError('无法确认所选应用的独立启动别名，尚未启动默认配置')
    removed = {name.upper() for name in environment_unset}
    inherited = {key: value for key, value in os.environ.items() if key.upper() not in removed}
    return subprocess.Popen([str(launcher), *arguments], cwd=home,
                            env={**inherited, **environment},
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP, close_fds=True)
